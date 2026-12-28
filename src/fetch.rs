//! Careful downloading of source pages for board analysis.
//!
//! This module is an SSRF boundary, not just an HTTP convenience. The important
//! property is that DNS filtering happens in ureq's resolver: the resolver is
//! the component that hands the connector the exact socket addresses it may
//! dial. Since every private/local/special address is removed there, a hostname
//! cannot pass validation and then re-resolve to loopback when the connection
//! is made. ureq resolves again for every redirect, so the same filter applies
//! to each redirect hop.

use std::fmt;
use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use ureq::http::Uri;
use ureq::unversioned::resolver::{DefaultResolver, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::{Agent, Error as UreqError, ResponseExt};

pub const MAX_SOURCE_BYTES: usize = 5 * 1024 * 1024;
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
pub const MAX_REDIRECTS: u32 = 5;

/// The text Kupu will hand to the analysis agent. `text` is already converted
/// to plain text for HTML; `truncated` refers to the 5 MiB input cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchResult {
    pub text: String,
    pub truncated: bool,
    pub content_type: String,
    pub final_url: String,
}

/// A resolver that returns only addresses Kupu is allowed to dial.
///
/// This is deliberately a resolver wrapper rather than a post-DNS preflight:
/// ureq gives the returned set directly to the connector, so the IP that will
/// actually be used is the IP that was validated. Redirects call back into
/// this resolver for their target URI.
#[derive(Default)]
struct PublicResolver {
    inner: DefaultResolver,
}

impl fmt::Debug for PublicResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PublicResolver").finish()
    }
}

impl Resolver for PublicResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, UreqError> {
        let resolved = self.inner.resolve(uri, config, timeout)?;
        let mut filtered = self.empty();
        let mut rejected = Vec::new();
        for addr in resolved.iter() {
            if is_forbidden_ip(addr.ip()) {
                rejected.push(addr.ip());
            } else {
                filtered.push(*addr);
            }
        }
        if filtered.is_empty() {
            let detail = if rejected.is_empty() {
                "no usable address".to_string()
            } else {
                format!(
                    "local/private/special address rejected: {}",
                    rejected
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            };
            return Err(UreqError::Io(io::Error::new(
                io::ErrorKind::PermissionDenied,
                detail,
            )));
        }
        Ok(filtered)
    }
}

fn fetch_config() -> ureq::config::Config {
    Agent::config_builder()
        // A proxy would be the thing actually connected to, making target-IP
        // validation meaningless. Kupu must dial the checked address directly.
        .proxy(None)
        .max_redirects(MAX_REDIRECTS)
        .max_redirects_will_error(true)
        .timeout_global(Some(FETCH_TIMEOUT))
        .timeout_per_call(Some(FETCH_TIMEOUT))
        .user_agent("kupu/0.1 source-analysis")
        .build()
}

/// Validate the URL shape before DNS or network use. Redirect targets get the
/// same treatment because ureq parses and resolves them as URIs in the same
/// request path.
pub fn validate_url(url: &str) -> Result<()> {
    let uri: Uri = url
        .parse()
        .with_context(|| format!("invalid source url: {url}"))?;
    match uri.scheme_str() {
        Some("http") | Some("https") => {}
        _ => bail!("source url must use http or https: {url}"),
    }
    let Some(authority) = uri.authority() else {
        bail!("source url must include a host: {url}");
    };
    if authority.host().trim().is_empty() {
        bail!("source url must include a host: {url}");
    }
    Ok(())
}

fn agent() -> Agent {
    Agent::with_parts(
        fetch_config(),
        DefaultConnector::default(),
        PublicResolver::default(),
    )
}

/// Download and convert a source page. This function is blocking by design;
/// callers in async context should use `spawn_blocking`.
pub fn fetch_url(url: &str) -> Result<FetchResult> {
    validate_url(url)?;
    let response = agent()
        .get(url)
        .header(
            "Accept",
            "text/html, application/xhtml+xml, text/plain, text/markdown, text/x-markdown",
        )
        .call()
        .with_context(|| format!("downloading {url}"))?;
    let content_type = response
        .body()
        .mime_type()
        .unwrap_or("")
        .to_ascii_lowercase();
    let final_url = response.get_uri().to_string();
    let reader = response
        .into_body()
        .into_with_config()
        // ureq's own limit errors when it is exceeded. We need the first 5 MiB
        // instead, so the inner reader is effectively unbounded and the outer
        // `take` performs the truncation.
        .limit(u64::MAX)
        .lossy_utf8(true)
        .reader();
    let mut limited = reader.take(MAX_SOURCE_BYTES as u64 + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .with_context(|| format!("reading the body of {url}"))?;
    let truncated = bytes.len() > MAX_SOURCE_BYTES;
    if truncated {
        bytes.truncate(MAX_SOURCE_BYTES);
    }
    // `lossy_utf8` and ureq's charset decoding have already normalised text
    // bodies. `from_utf8_lossy` is kept as a final boundary for a missing or
    // misleading charset header.
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let text = convert_text(&content_type, &text)
        .with_context(|| format!("unsupported source content at {url}"))?;
    Ok(FetchResult {
        text,
        truncated,
        content_type,
        final_url,
    })
}

fn convert_text(content_type: &str, text: &str) -> Result<String> {
    match content_type {
        "text/html" | "application/xhtml+xml" => html2text::config::plain_no_decorate()
            .allow_width_overflow()
            .string_from_read(text.as_bytes(), 100)
            .context("converting HTML to text"),
        "text/plain" | "text/markdown" | "text/x-markdown" | "application/markdown" => {
            Ok(text.to_string())
        }
        "" => bail!("missing Content-Type"),
        other => bail!("unsupported Content-Type: {other}"),
    }
}

/// Conservative public-internet check. Anything local, private, multicast,
/// documentation, reserved, translation/transition-specific, or otherwise not
/// ordinary global unicast is refused. Rejecting a few rare special-use public
/// assignments is intentional; accepting an internal address is the failure
/// mode this function exists to prevent.
fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

fn ipv4_in(addr: Ipv4Addr, network: [u8; 4], bits: u32) -> bool {
    let shift = 32u32.saturating_sub(bits);
    if bits == 0 {
        return true;
    }
    (u32::from(addr) ^ u32::from(Ipv4Addr::from(network))) >> shift == 0
}

fn is_forbidden_ipv4(addr: Ipv4Addr) -> bool {
    if addr.is_private()
        || addr.is_loopback()
        || addr.is_link_local()
        || addr.is_multicast()
        || addr.is_broadcast()
        || addr.is_unspecified()
        || addr.is_documentation()
    {
        return true;
    }
    const SPECIAL: &[([u8; 4], u32)] = &[
        ([0, 0, 0, 0], 8),       // "this network"
        ([100, 64, 0, 0], 10),   // carrier-grade NAT
        ([192, 0, 0, 0], 24),    // IETF protocol assignments
        ([192, 31, 196, 0], 24), // AS112
        ([192, 52, 193, 0], 24), // AMT
        ([192, 88, 99, 0], 24),  // deprecated 6to4 relay anycast
        ([192, 175, 48, 0], 24), // AS112
        ([198, 18, 0, 0], 15),   // benchmarking
        ([240, 0, 0, 0], 4),     // reserved, includes broadcast
    ];
    SPECIAL.iter().any(|(net, bits)| ipv4_in(addr, *net, *bits))
}

fn is_forbidden_ipv6(addr: Ipv6Addr) -> bool {
    if let Some(v4) = addr.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    if addr.is_loopback()
        || addr.is_multicast()
        || addr.is_unspecified()
        || addr.is_unique_local()
        || addr.is_unicast_link_local()
    {
        return true;
    }
    let s = addr.segments();
    // Deprecated IPv4-compatible addresses ::/96.
    if s[..6].iter().all(|part| *part == 0) {
        return true;
    }
    // 100::/64 discard-only.
    if s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0 {
        return true;
    }
    // NAT64 Well-Known Prefix and local-use NAT64 prefix.
    if s[0] == 0x0064 && s[1] == 0xff9b {
        return true;
    }
    // Teredo, benchmarking, ORCHID/ORCHIDv2 and documentation ranges.
    if s[0] == 0x2001
        && (s[1] == 0x0000 || s[1] == 0x0002 || (0x0010..=0x002f).contains(&s[1]) || s[1] == 0x0db8)
    {
        return true;
    }
    // 6to4 transition addresses.
    if s[0] == 0x2002 {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use ureq::unversioned::resolver::Resolver;

    fn resolver_error(url: &str) -> String {
        let uri: Uri = url.parse().unwrap();
        let config = fetch_config();
        let err = PublicResolver::default()
            .resolve(
                &uri,
                &config,
                NextTimeout {
                    after: ureq::unversioned::transport::time::Duration::NotHappening,
                    reason: ureq::Timeout::Global,
                    ..NextTimeout::default()
                },
            )
            .unwrap_err();
        format!("{err:?}")
    }

    #[test]
    fn rejects_private_and_special_ipv4_literals() {
        for ip in [
            "10.0.0.8",
            "127.0.0.1",
            "169.254.1.1",
            "172.16.0.8",
            "192.168.1.10",
            "100.64.0.1",
            "192.0.2.10",
            "198.51.100.10",
            "203.0.113.10",
            "224.0.0.1",
            "240.0.0.1",
        ] {
            assert!(
                is_forbidden_ip(ip.parse::<IpAddr>().unwrap()),
                "{ip} must be forbidden"
            );
        }
        assert!(!is_forbidden_ip("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn rejects_private_and_special_ipv6_literals() {
        for ip in [
            "::1",
            "fc00::1",
            "fd00::1",
            "fe80::1",
            "ff02::1",
            "::",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "2001:db8::1",
            "2001::1",
            "2002::1",
            "64:ff9b::1",
        ] {
            assert!(
                is_forbidden_ip(ip.parse::<IpAddr>().unwrap()),
                "{ip} must be forbidden"
            );
        }
        assert!(!is_forbidden_ip("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn resolver_rejects_loopback_before_any_connection() {
        let err = resolver_error("http://127.0.0.1:8080/");
        assert!(err.contains("local/private/special"), "{err}");
    }

    #[test]
    fn the_same_resolver_check_applies_to_redirect_targets() {
        // ureq performs resolution for every redirect through the agent's
        // resolver. A literal loopback target is rejected before connecting;
        // this is the exact check a redirect to 127.0.0.1 hits.
        for target in [
            "http://127.0.0.1/admin",
            "http://[::1]/admin",
            "http://10.0.0.2/internal",
        ] {
            let err = resolver_error(target);
            assert!(err.contains("local/private/special"), "{target}: {err}");
        }
    }


    #[derive(Debug)]
    struct RedirectTestResolver {
        inner: PublicResolver,
    }

    impl Resolver for RedirectTestResolver {
        fn resolve(
            &self,
            uri: &Uri,
            config: &ureq::config::Config,
            timeout: NextTimeout,
        ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, UreqError> {
            // The first host is deliberately exempted so the test can put a
            // tiny redirector on loopback. Every other host — crucially the
            // redirect target — goes through the production public resolver.
            if uri.host() == Some("redirect.test") {
                let mut addrs = self.empty();
                let port = uri.port_u16().unwrap_or(80);
                addrs.push(std::net::SocketAddr::new(
                    std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                    port,
                ));
                return Ok(addrs);
            }
            self.inner.resolve(uri, config, timeout)
        }
    }

    #[test]
    fn a_redirect_to_loopback_is_rejected_before_the_second_connection() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let server_hits = hits.clone();
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let Ok(mut stream) = stream else { break };
                server_hits.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let response = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/admin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let agent = Agent::with_parts(
            fetch_config(),
            DefaultConnector::default(),
            RedirectTestResolver {
                inner: PublicResolver::default(),
            },
        );
        let err = agent
            .get(&format!("http://redirect.test:{port}/start"))
            .call()
            .unwrap_err();
        let err = format!("{err:?}");
        assert!(
            err.contains("local/private/special"),
            "redirect target must be rejected: {err}"
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "the redirect target itself must never be connected"
        );
        drop(server);
    }

    #[test]
    fn fetch_policy_is_direct_short_lived_and_redirect_limited() {
        let config = fetch_config();
        assert_eq!(config.max_redirects(), MAX_REDIRECTS);
        assert_eq!(config.timeouts().global, Some(FETCH_TIMEOUT));
        assert!(config.proxy().is_none(), "proxies bypass target-IP validation");
    }

    #[test]
    fn only_http_and_https_urls_pass_shape_validation() {
        assert!(validate_url("https://example.com/page").is_ok());
        assert!(validate_url("http://example.com/page").is_ok());
        for bad in [
            "ftp://example.com/file",
            "file:///etc/passwd",
            "https:///missing-host",
            "not a url",
        ] {
            assert!(validate_url(bad).is_err(), "must reject {bad}");
        }
    }

    #[test]
    fn html_is_converted_and_plain_text_is_kept() {
        let html = "<html><body><h1>Title</h1><script>bad()</script><p>Hello <b>world</b>.</p></body></html>";
        let converted = convert_text("text/html", html).unwrap();
        assert!(converted.contains("Title"), "{converted}");
        assert!(converted.contains("Hello world."), "{converted}");
        assert!(!converted.contains("bad()"), "{converted}");

        assert_eq!(convert_text("text/plain", "as is\n").unwrap(), "as is\n");
        assert_eq!(
            convert_text("text/markdown", "# md\n").unwrap(),
            "# md\n"
        );
    }

    #[test]
    fn pdf_and_other_content_types_are_clear_refusals() {
        for mime in ["application/pdf", "application/octet-stream", "image/png", ""] {
            let err = convert_text(mime, "x").unwrap_err().to_string();
            assert!(
                err.contains("unsupported Content-Type") || err.contains("missing Content-Type"),
                "{mime}: {err}"
            );
        }
    }
}

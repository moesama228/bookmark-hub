//! Ego Lite advertises Google Chrome in both UA and client hints. Use the
//! requesting loopback connection only as a suggestion, never for authentication.
use std::net::SocketAddr;

pub async fn hint(peer: SocketAddr, local: SocketAddr) -> Option<&'static str> {
    // No locks on Hub state, no unbounded queue of helper processes.
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    if !cfg!(target_os = "macos") {
        return None;
    }
    let slot = SLOTS.try_acquire().ok()?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let output = std::process::Command::new("/usr/sbin/lsof")
            .args(["-nP", "+c", "0", "-a", "-sTCP:ESTABLISHED", "-Fpcn"])
            .args([
                "-c",
                "ego Helper",
                "-c",
                "Microsoft Edge Helper",
                "-c",
                "Google Chrome",
            ])
            .arg(format!("-iTCP@{peer}"))
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        identify(&String::from_utf8_lossy(&output.stdout), peer, local)
    })
    .await
    .ok()?
}

fn identify(fields: &str, peer: SocketAddr, local: SocketAddr) -> Option<&'static str> {
    let connection = format!("n{peer}->{local}");
    let mut command = "";
    for line in fields.lines() {
        if line.starts_with('p') {
            command = "";
        } else if let Some(name) = line.strip_prefix('c') {
            command = name;
        } else if line == connection {
            return match command {
                s if s.starts_with("ego Helper") => Some("Ego Lite"),
                s if s.starts_with("Microsoft Edge Helper") => Some("Edge"),
                s if s.starts_with("Google Chrome Helper")
                    || s.starts_with("Google Chrome for Testing ") =>
                {
                    Some("Chrome")
                }
                _ => None,
            };
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_client_end_of_this_connection_can_suggest_a_browser() {
        let peer = "127.0.0.1:50123".parse().unwrap();
        let local = "127.0.0.1:17439".parse().unwrap();
        let other = format!(
            "p12\ncGoogle Chrome Helper\nf22\nn{local}->{peer}\nf23\nn{peer}->127.0.0.1:443\n"
        );
        assert_eq!(identify(&other, peer, local), None);
        for (command, expected) in [
            ("ego Helper (Aperitif)", Some("Ego Lite")),
            ("Microsoft Edge Helper", Some("Edge")),
            ("Google Chrome Helper", Some("Chrome")),
            ("Google Chrome for Testing Helpe", Some("Chrome")),
            ("unknown", None),
        ] {
            let fields = format!("{other}p13\nc{command}\nf33\nn{peer}->{local}\n");
            assert_eq!(identify(&fields, peer, local), expected);
        }
    }
}

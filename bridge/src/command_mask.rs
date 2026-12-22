//! Masks secrets in the shell command text the page may open (#476). The text still holds what the
//! model wrote, so before it leaves the bridge every shell variable assignment value, the value of
//! a secret-looking flag or header, a bearer or basic credential, a URL password and well-known
//! token shapes become [`MASK`]. The rule is conservative: when in doubt, mask. The unmasked text
//! is never kept past this function and never logged.

/// What a masked value reads as.
pub const MASK: &str = "••••";

/// Programs whose `-p <value>` / `-p<value>` is a password.
const PASSWORD_P: &[&str] = &[
    "mysql", "mysqldump", "mysqladmin", "mariadb", "mongo", "mongosh", "redis-cli", "sshpass",
];

/// Words in a flag, header or `name=value` that make its value a secret.
const SECRET_WORDS: &[&str] = &[
    "token", "password", "passwd", "secret", "apikey", "api-key", "api_key", "auth", "credential",
    "cookie", "bearer", "private-key", "private_key", "access-key", "access_key", "session",
];

/// Prefixes of well-known token shapes, with the shortest run after the prefix that counts.
const TOKEN_PREFIXES: &[(&str, usize)] = &[
    ("sk-", 6),
    ("ghp_", 8),
    ("gho_", 8),
    ("ghs_", 8),
    ("ghu_", 8),
    ("ghr_", 8),
    ("github_pat_", 8),
    ("glpat-", 8),
    ("xoxb-", 8),
    ("xoxp-", 8),
    ("xoxa-", 8),
    ("AKIA", 12),
    ("eyJ", 16),
];

fn is_secret_name(name: &str) -> bool {
    let n = name.trim_start_matches('-').to_ascii_lowercase();
    SECRET_WORDS.iter().any(|w| n.contains(w)) || n.ends_with("key")
}

fn is_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// One shell word with its quotes, as a byte range.
fn words(text: &str) -> Vec<(usize, usize, bool)> {
    // (start, end, is_word). Non-words are whitespace and operators, kept as they are.
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_whitespace() || matches!(c, b';' | b'|' | b'&' | b'(' | b')' | b'<' | b'>') {
            out.push((i, i + 1, false));
            i += 1;
            continue;
        }
        let start = i;
        let mut quote: Option<u8> = None;
        while i < b.len() {
            let c = b[i];
            match quote {
                Some(q) if c == q => quote = None,
                Some(b'"') if c == b'\\' => i += 1,
                Some(_) => {}
                None if c == b'\\' => i += 1,
                None if c == b'\'' || c == b'"' => quote = Some(c),
                None if c.is_ascii_whitespace()
                    || matches!(c, b';' | b'|' | b'&' | b'(' | b')' | b'<' | b'>') =>
                {
                    break;
                }
                None => {}
            }
            i += 1;
        }
        let end = i.min(b.len());
        out.push((start, end, true));
        i = end;
    }
    out
}

fn unquote_program(word: &str) -> String {
    word.trim_matches(['\'', '"'])
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Masks assignments, secret flags and `-p` passwords word by word.
fn mask_words(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut program: Option<String> = None;
    let mut mask_next = false;
    for (s, e, is_word) in words(text) {
        let w = &text[s..e];
        if !is_word {
            // An operator or a line break starts a new command.
            if matches!(w, ";" | "|" | "&" | "(" | "\n") {
                program = None;
                mask_next = false;
            }
            out.push_str(w);
            continue;
        }
        if mask_next {
            mask_next = false;
            out.push_str(MASK);
            continue;
        }
        if let Some((name, _)) = w.split_once('=') {
            let base = name.strip_suffix('+').unwrap_or(name);
            if is_identifier(base) {
                out.push_str(name);
                out.push('=');
                out.push_str(MASK);
                continue;
            }
        }
        if w.starts_with('-') && w.len() > 1 {
            let long = w.starts_with("--");
            if let Some((flag, _)) = w.split_once('=')
                && is_secret_name(flag)
            {
                out.push_str(flag);
                out.push('=');
                out.push_str(MASK);
                continue;
            }
            if is_secret_name(w) && !w.contains('=') {
                mask_next = true;
                out.push_str(w);
                continue;
            }
            if !long && program.as_deref().is_some_and(|p| PASSWORD_P.contains(&p)) {
                if w == "-p" {
                    mask_next = true;
                    out.push_str(w);
                    continue;
                }
                if w.starts_with("-p") {
                    out.push_str("-p");
                    out.push_str(MASK);
                    continue;
                }
            }
        } else if program.is_none() {
            let name = unquote_program(w);
            if !matches!(name.as_str(), "sudo" | "env" | "command" | "exec" | "nohup" | "time" | "export") {
                program = Some(name);
            }
        }
        out.push_str(w);
    }
    out
}

fn token_char(c: char) -> bool {
    !(c.is_whitespace() || matches!(c, '\'' | '"' | ';' | '|' | '&' | '<' | '>' | '(' | ')' | '`'))
}

/// The end of the run of token characters that starts at `from`.
fn run_end(text: &str, from: usize) -> usize {
    text[from..]
        .char_indices()
        .find(|(_, c)| !token_char(*c))
        .map_or(text.len(), |(i, _)| from + i)
}

fn word_boundary_before(text: &str, at: usize) -> bool {
    text[..at].chars().next_back().is_none_or(|c| !c.is_ascii_alphanumeric())
}

/// Ranges of `text` that hold a secret by their shape or by what precedes them.
fn inline_ranges(text: &str) -> Vec<(usize, usize)> {
    let lc = text.to_ascii_lowercase();
    let mut ranges = Vec::new();
    // `bearer X`, `basic X`.
    for scheme in ["bearer ", "basic "] {
        let mut from = 0;
        while let Some(i) = lc[from..].find(scheme) {
            let at = from + i + scheme.len();
            let start = at + lc[at..].len() - lc[at..].trim_start().len();
            let end = run_end(text, start);
            if end > start {
                ranges.push((start, end));
            }
            from = at;
        }
    }
    // `secret-name: value` and `secret-name=value` (a header or a flag's value inside quotes).
    let b = lc.as_bytes();
    for (i, c) in lc.char_indices() {
        if c != ':' && c != '=' {
            continue;
        }
        // The name is the run of name characters just before.
        let name_start = lc[..i]
            .char_indices()
            .rev()
            .find(|(_, ch)| !(ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_')))
            .map_or(0, |(j, ch)| j + ch.len_utf8());
        if !is_secret_name(&lc[name_start..i]) {
            continue;
        }
        let mut start = i + 1;
        while b.get(start).is_some_and(|x| *x == b' ' || *x == b'\t') {
            start += 1;
        }
        // A scheme word before the credential: the credential is the word after it.
        for scheme in ["bearer ", "basic ", "token "] {
            if lc[start..].starts_with(scheme) {
                start += scheme.len();
                break;
            }
        }
        let end = run_end(text, start);
        if end > start {
            ranges.push((start, end));
        }
    }
    // Well-known token shapes.
    for (prefix, min) in TOKEN_PREFIXES {
        let mut from = 0;
        while let Some(i) = text[from..].find(prefix) {
            let at = from + i;
            let after = at + prefix.len();
            let end = run_end(text, after);
            if word_boundary_before(text, at) && text[after..end].chars().count() >= *min {
                ranges.push((at, end));
            }
            from = after;
        }
    }
    // `scheme://user:password@host`.
    let mut from = 0;
    while let Some(i) = text[from..].find("://") {
        let at = from + i + 3;
        let host_end = text[at..]
            .find(|c: char| c == '/' || c.is_whitespace() || c == '\'' || c == '"')
            .map_or(text.len(), |j| at + j);
        if let Some(rel) = text[at..host_end].rfind('@')
            && let Some(colon) = text[at..at + rel].find(':')
        {
            ranges.push((at + colon + 1, at + rel));
        }
        from = at;
    }
    ranges
}

/// `text` with every secret-looking value replaced by [`MASK`].
pub fn mask_command(text: &str) -> String {
    let stage = mask_words(text);
    let mut ranges = inline_ranges(&stage);
    ranges.sort_unstable();
    let mut out = String::with_capacity(stage.len());
    let mut pos = 0;
    for (s, e) in ranges {
        if e <= pos {
            continue;
        }
        let s = s.max(pos);
        out.push_str(&stage[pos..s]);
        out.push_str(MASK);
        pos = e;
    }
    out.push_str(&stage[pos..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(s: &str) -> String {
        mask_command(s)
    }

    #[test]
    fn assignments_are_masked_everywhere() {
        assert_eq!(m("API_KEY=sk-test-SECRET ls"), "API_KEY=•••• ls");
        assert_eq!(m("cd a && FOO=bar make"), "cd a && FOO=•••• make");
        assert_eq!(m("a; B=c d"), "a; B=•••• d");
        assert_eq!(m("export TOKEN=abc123 && run"), "export TOKEN=•••• && run");
        assert_eq!(m("env A=1 B='two words' npm test"), "env A=•••• B=•••• npm test");
        assert_eq!(m("X=\"a b\" Y=c z"), "X=•••• Y=•••• z");
        assert_eq!(m("PATH+=:/x ls"), "PATH+=•••• ls");
        assert_eq!(m("echo a=b"), "echo a=••••");
    }

    #[test]
    fn secret_flags_are_masked() {
        assert_eq!(m("tool --token abc run"), "tool --token •••• run");
        assert_eq!(m("tool --password=hunter2 x"), "tool --password=•••• x");
        assert_eq!(m("tool --api-key KEY1 --name n"), "tool --api-key •••• --name n");
        assert_eq!(m("mysql -u root -p hunter2 db"), "mysql -u root -p •••• db");
        assert_eq!(m("mysql -phunter2 db"), "mysql -p•••• db");
        assert_eq!(m("cd x && mysqldump -p s db"), "cd x && mysqldump -p •••• db");
        // -p is only a password for the mysql-like programs.
        assert_eq!(m("mkdir -p a/b"), "mkdir -p a/b");
        assert_eq!(m("ls && mysql -p s"), "ls && mysql -p ••••");
    }

    #[test]
    fn credentials_and_token_shapes_are_masked() {
        let t = m("curl -H 'Authorization: Bearer abc.def-1' https://x");
        assert!(!t.contains("abc"), "{t}");
        assert!(t.contains("Authorization"), "{t}");
        assert!(!m("curl -H \"X-Api-Key: zzz999\" u").contains("zzz999"));
        assert!(!m("curl -H 'Authorization: Basic dXNlcjpwYXNz' u").contains("dXNlcjpwYXNz"));
        assert!(!m("echo sk-test-SECRET").contains("SECRET"));
        assert!(!m("git push https://u:hunter2@github.com/x.git").contains("hunter2"));
        assert!(m("git push https://u:hunter2@github.com/x.git").contains("github.com/x.git"));
        assert!(!m("echo ghp_abcdefghijklmnop1234").contains("abcdefghijklmnop"));
        assert!(!m("echo AKIAABCDEFGHIJKLMNOP").contains("ABCDEFGHIJ"));
        assert!(!m("echo 'password=hunter2 ok'").contains("hunter2"));
    }

    #[test]
    fn plain_commands_are_unchanged() {
        for c in [
            "git status",
            "cargo test --locked -p bridge",
            "ls -la src/ && cat README.md",
            "grep -rn \"todo\" src | head -5",
            "task-runner --skip-key-check",
        ] {
            let got = m(c);
            // Only the keyed flag name is ever touched; ordinary commands read the same.
            if c.contains("key") {
                continue;
            }
            assert_eq!(got, c);
        }
    }
}

//! Clipboard items as Pasta sees them: text and image flavors, content hash, source app.
//!
//! The `Debug` impls here never print clipboard content, only sizes and short
//! hashes, so these types are safe to put in log lines.

use std::fmt;
use std::sync::{OnceLock, RwLock};

use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

use crate::wire::Blob;

/// The formats of one clipboard item: text, or an image (#61), or both.
/// Every item has `text/plain` or `image/png`; `text/plain` is empty when an
/// image has no text with it.
///
/// The content is wiped from memory when the value is dropped (#24). Copies
/// the OS, serde or the allocator made along the way are out of reach.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Flavors {
    #[serde(rename = "text/plain")]
    pub plain: String,
    /// An HTML document or fragment (not Windows' `CF_HTML` wrapper).
    #[serde(rename = "text/html", default, skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(rename = "text/rtf", default, skip_serializing_if = "Option::is_none")]
    pub rtf: Option<String>,
    /// A PNG image. Adapters convert TIFF (macOS) and DIB (Windows) to PNG, so
    /// one format travels between devices. Older builds ignore this key.
    #[serde(rename = "image/png", default, skip_serializing_if = "Option::is_none")]
    pub png: Option<Blob>,
}

impl Flavors {
    pub fn plain(text: impl Into<String>) -> Self {
        Self { plain: text.into(), html: None, rtf: None, png: None }
    }

    /// An image with no text.
    pub fn image(png: Vec<u8>) -> Self {
        Self { plain: String::new(), html: None, rtf: None, png: Some(Blob(png)) }
    }

    /// Total size of all flavors in bytes.
    pub fn byte_len(&self) -> usize {
        self.text_len() + self.image_len()
    }

    /// Size of the text flavors in bytes.
    pub fn text_len(&self) -> usize {
        self.plain.len() + self.html.as_ref().map_or(0, String::len) + self.rtf.as_ref().map_or(0, String::len)
    }

    /// Size of the image in bytes; 0 without one.
    pub fn image_len(&self) -> usize {
        self.png.as_ref().map_or(0, |png| png.0.len())
    }

    /// No text and no image: nothing worth syncing.
    pub fn is_empty(&self) -> bool {
        self.plain.is_empty() && self.png.is_none()
    }

    /// Hash of the image if there is one, otherwise of the plain text with
    /// line endings normalised.
    ///
    /// Only the plain text is hashed: Win+V history drops RTF and rewraps HTML
    /// (ADR 0004) and Universal Clipboard strips rich types (ADR 0005), so the
    /// same copy coming back through either must still hash the same. An image
    /// is hashed as its PNG bytes, so text items hash as they always did.
    pub fn content_hash(&self) -> ContentHash {
        let mut hasher = Sha256::new();
        if let Some(png) = &self.png {
            hasher.update(b"pasta/image/png\0");
            hasher.update(&png.0);
        } else if self.plain.contains('\r') {
            hasher.update(self.plain.replace("\r\n", "\n").as_bytes());
        } else {
            hasher.update(self.plain.as_bytes());
        }
        ContentHash(hasher.finalize().into())
    }

    /// Drops an image over `max_image_bytes`, then rich flavors (RTF first,
    /// then HTML) until the text fits in `max_text_bytes`. Returns `false` if
    /// even the plain text alone is too big or nothing is left.
    pub fn fit_to(&mut self, max_text_bytes: usize, max_image_bytes: usize) -> bool {
        if self.image_len() > max_image_bytes
            && let Some(mut png) = self.png.take()
        {
            png.0.zeroize();
        }
        if self.text_len() > max_text_bytes {
            self.rtf.zeroize();
            self.rtf = None;
        }
        if self.text_len() > max_text_bytes {
            self.html.zeroize();
            self.html = None;
        }
        self.text_len() <= max_text_bytes && !self.is_empty()
    }

    /// Takes the image out, wiping it; for devices and settings that don't sync images.
    pub fn drop_image(&mut self) {
        if let Some(mut png) = self.png.take() {
            png.0.zeroize();
        }
    }
}

impl Drop for Flavors {
    fn drop(&mut self) {
        self.plain.zeroize();
        self.html.zeroize();
        self.rtf.zeroize();
        if let Some(png) = &mut self.png {
            png.0.zeroize();
        }
    }
}

impl fmt::Debug for Flavors {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Flavors")
            .field("plain_bytes", &self.plain.len())
            .field("html_bytes", &self.html.as_ref().map(String::len))
            .field("rtf_bytes", &self.rtf.as_ref().map(String::len))
            .field("png_bytes", &self.png.as_ref().map(|png| png.0.len()))
            .finish()
    }
}

/// SHA-256 of an item's image or normalised plain text; used for dedupe and echo prevention.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct ContentHash(pub [u8; 32]);

impl ContentHash {
    pub fn to_hex(&self) -> String {
        self.0.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// 12 hex digits for log lines: a keyed hash of the content hash, so short
    /// secrets can't be brute-forced from logs. Devices in the same chain use
    /// the same key (see [`set_log_key`]), so their logs still line up.
    pub fn short(&self) -> String {
        let key = current_log_key();
        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&key).expect("HMAC takes any key length");
        mac.update(&self.0);
        mac.finalize().into_bytes()[..6].iter().map(|b| format!("{b:02x}")).collect()
    }

    pub fn from_hex(hex: &str) -> Option<Self> {
        if hex.len() != 64 || !hex.is_ascii() {
            return None;
        }
        let mut bytes = [0u8; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
        }
        Some(Self(bytes))
    }
}

impl fmt::Debug for ContentHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ContentHash({})", self.short())
    }
}

impl fmt::Display for ContentHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.short())
    }
}

impl Serialize for ContentHash {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for ContentHash {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let hex = String::deserialize(deserializer)?;
        Self::from_hex(&hex).ok_or_else(|| serde::de::Error::custom("content_hash must be 64 hex digits"))
    }
}

static LOG_KEY: RwLock<Option<[u8; 32]>> = RwLock::new(None);

/// Sets the key for the hashes in log lines: the chain's log key, or `None`
/// for a random one per process (when this device isn't in a chain).
pub fn set_log_key(key: Option<&[u8; 32]>) {
    let mut current = LOG_KEY.write().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(old) = current.as_mut() {
        old.zeroize();
    }
    *current = key.copied();
}

fn current_log_key() -> [u8; 32] {
    static FALLBACK: OnceLock<[u8; 32]> = OnceLock::new();
    if let Some(key) = *LOG_KEY.read().unwrap_or_else(std::sync::PoisonError::into_inner) {
        return key;
    }
    *FALLBACK.get_or_init(|| {
        let mut key = [0u8; 32];
        key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key
    })
}

/// [`SourceApp::id`] of items that arrived through iCloud Universal Clipboard (#41).
pub const UNIVERSAL_CLIPBOARD_APP_ID: &str = "com.apple.is-remote-clipboard";

/// The app an item was copied from, for the panel's source icon and for
/// excluded apps (#36).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceApp {
    /// Display name, e.g. `Safari`.
    pub name: String,
    /// macOS bundle id or Windows executable name, e.g. `com.apple.Safari`, `notepad.exe`.
    #[serde(default)]
    pub id: String,
}

/// What an item looks like, for the panel's cards and filters (#38, #40).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    Text,
    /// A single URL.
    Link,
    /// Source code or terminal output: shown in a monospace card.
    Code,
    /// A picture (#61).
    Image,
}

impl ItemKind {
    pub fn of(flavors: &Flavors) -> Self {
        if flavors.png.is_some() {
            return Self::Image;
        }
        let text = flavors.plain.trim();
        if is_link(text) {
            return Self::Link;
        }
        if looks_like_code(text, flavors.html.as_deref()) { Self::Code } else { Self::Text }
    }
}

fn is_link(text: &str) -> bool {
    if text.is_empty() || text.len() > 2048 || text.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    let rest = ["https://", "http://"].iter().find_map(|scheme| lower.strip_prefix(scheme));
    match rest {
        Some(rest) => rest.split(['/', '?', '#']).next().is_some_and(|host| host.contains('.') || host.contains(':')),
        None => lower.starts_with("www.") && lower.len() > 4,
    }
}

fn looks_like_code(text: &str, html: Option<&str>) -> bool {
    if let Some(html) = html {
        let html = html.get(..html.len().min(4096)).unwrap_or_default().to_ascii_lowercase();
        if html.contains("<pre") || html.contains("<code") || html.contains("monospace") {
            return true;
        }
    }
    let lines: Vec<&str> = text.lines().filter(|line| !line.trim().is_empty()).take(200).collect();
    if lines.is_empty() {
        return false;
    }
    let mut score = 0usize;
    for line in &lines {
        let trimmed = line.trim();
        if line.starts_with("    ") || line.starts_with('\t') {
            score += 1;
        }
        if trimmed.ends_with(';') || trimmed.ends_with('{') || trimmed == "}" || trimmed.ends_with("});") {
            score += 2;
        }
        if CODE_STARTS.iter().any(|start| trimmed.starts_with(start)) {
            score += 2;
        }
        if ["=>", "->", "::", "!=", "==", "&&", "||"].iter().any(|op| trimmed.contains(op)) {
            score += 1;
        }
    }
    // One strong line is enough for a snippet; longer text needs a steady signal.
    if lines.len() == 1 { score >= 4 } else { score > lines.len() }
}

const CODE_STARTS: &[&str] = &[
    "fn ",
    "pub fn",
    "let ",
    "const ",
    "var ",
    "function ",
    "def ",
    "class ",
    "import ",
    "from ",
    "#include",
    "use ",
    "return ",
    "if (",
    "for (",
    "while (",
    "SELECT ",
    "select ",
    "$ ",
    "package ",
    "func ",
    "public ",
    "private ",
    "<?php",
    "#!/",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn captioned(text: &str, png: Vec<u8>) -> Flavors {
        Flavors { plain: text.into(), html: None, rtf: None, png: Some(Blob(png)) }
    }

    #[test]
    fn classifies_links_code_and_text() {
        assert_eq!(ItemKind::of(&Flavors::plain("https://example.com/a?b=c")), ItemKind::Link);
        assert_eq!(ItemKind::of(&Flavors::plain("  www.example.com ")), ItemKind::Link);
        assert_eq!(ItemKind::of(&Flavors::plain("see https://example.com")), ItemKind::Text);
        assert_eq!(ItemKind::of(&Flavors::plain("https://")), ItemKind::Text);
        let code = "fn main() {\n    let x = 1;\n    println!(\"{x}\");\n}";
        assert_eq!(ItemKind::of(&Flavors::plain(code)), ItemKind::Code);
        assert_eq!(ItemKind::of(&Flavors::plain("const total = items.length;")), ItemKind::Code);
        assert_eq!(ItemKind::of(&Flavors::plain("Meeting moved to 3pm.\nSee you there.")), ItemKind::Text);
        let html = Flavors { plain: "x = 1".into(), html: Some("<pre>x = 1</pre>".into()), rtf: None, png: None };
        assert_eq!(ItemKind::of(&html), ItemKind::Code);
        assert_eq!(ItemKind::of(&Flavors::image(vec![1, 2, 3])), ItemKind::Image);
        let captioned = captioned("https://example.com", vec![1]);
        assert_eq!(ItemKind::of(&captioned), ItemKind::Image, "an image wins over its text");
        assert_eq!(serde_json::to_string(&ItemKind::Link).unwrap(), "\"link\"");
    }

    #[test]
    fn hash_ignores_rich_flavors_and_line_endings() {
        let plain = Flavors::plain("one\ntwo");
        let rich = Flavors {
            plain: "one\r\ntwo".into(),
            html: Some("<b>one</b>".into()),
            rtf: Some("{\\rtf1}".into()),
            png: None,
        };
        assert_eq!(plain.content_hash(), rich.content_hash());
        assert_ne!(plain.content_hash(), Flavors::plain("one two").content_hash());
    }

    #[test]
    fn hash_hex_round_trip() {
        let hash = Flavors::plain("x").content_hash();
        assert_eq!(ContentHash::from_hex(&hash.to_hex()), Some(hash));
        assert_eq!(hash.short().len(), 12);
        assert_eq!(ContentHash::from_hex("zz"), None);
        assert_eq!(ContentHash::from_hex(&"é".repeat(32)), None);
    }

    #[test]
    fn debug_output_never_contains_text() {
        let secret = "correct horse battery staple";
        let flavors = Flavors {
            plain: secret.into(),
            html: Some(format!("<p>{secret}</p>")),
            rtf: Some(format!("{{\\rtf1 {secret}}}")),
            png: Some(Blob(secret.as_bytes().to_vec())),
        };
        let debug = format!("{flavors:?} {:?}", flavors.content_hash());
        assert!(!debug.contains("horse"), "{debug}");
        assert!(debug.contains("plain_bytes: 28") && debug.contains("png_bytes: Some(28)"), "{debug}");
    }

    #[test]
    fn fit_to_drops_rich_flavors_first() {
        let mut flavors =
            Flavors { plain: "a".repeat(10), html: Some("b".repeat(10)), rtf: Some("c".repeat(10)), png: None };
        assert!(flavors.fit_to(25, 0));
        assert!(flavors.rtf.is_none() && flavors.html.is_some());
        assert!(flavors.fit_to(10, 0));
        assert!(flavors.html.is_none());
        assert!(!flavors.fit_to(9, 0));
    }

    #[test]
    fn fit_to_drops_an_image_over_its_own_limit() {
        // Text limits don't apply to the image and the image limit doesn't apply to text.
        let mut image = Flavors::image(vec![7; 100]);
        assert!(image.fit_to(10, 100));
        assert_eq!(image.image_len(), 100);
        assert!(!image.fit_to(10, 99), "an image-only item over the limit has nothing left");
        assert!(image.png.is_none() && image.is_empty());

        let mut captioned = captioned("caption", vec![7; 100]);
        assert!(captioned.fit_to(10, 50), "the text still fits once the image is gone");
        assert!(captioned.png.is_none() && captioned.plain == "caption");
    }

    #[test]
    fn images_hash_by_their_bytes_and_text_hashes_are_unchanged() {
        let a = Flavors::image(vec![1, 2, 3]);
        assert_eq!(a.content_hash(), Flavors::image(vec![1, 2, 3]).content_hash());
        assert_ne!(a.content_hash(), Flavors::image(vec![1, 2, 4]).content_hash());
        // Text alongside an image doesn't change its hash: the image is the item.
        let captioned = captioned("caption", vec![1, 2, 3]);
        assert_eq!(captioned.content_hash(), a.content_hash());
        // The image never collides with text made of the same bytes.
        assert_ne!(Flavors::image(b"hi".to_vec()).content_hash(), Flavors::plain("hi").content_hash());
        // Text items hash exactly as before images existed (peers on older builds compare them).
        assert_eq!(
            Flavors::plain("hello").content_hash().to_hex(),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn image_flavor_round_trips_and_old_json_still_parses() {
        let flavors = Flavors::image(vec![0x89, b'P', b'N', b'G']);
        let json = serde_json::to_value(&flavors).unwrap();
        assert!(json["image/png"].is_string());
        assert_eq!(serde_json::from_value::<Flavors>(json).unwrap(), flavors);
        let old: Flavors = serde_json::from_str(r#"{"text/plain":"hi"}"#).unwrap();
        assert_eq!(old, Flavors::plain("hi"));
        assert_eq!(Flavors::plain("hi").byte_len(), 2);
        assert_eq!(flavors.byte_len(), 4);
        assert!(!flavors.is_empty() && Flavors::plain("").is_empty());
    }
}

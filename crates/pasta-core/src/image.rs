//! Images on the clipboard (#61): PNG checks and thumbnails.
//!
//! Every image travels as PNG. Receivers check the signature and header
//! without decoding; only thumbnails decode, under [`decode_limits`], so a
//! small file that claims to be huge can't exhaust memory.

use std::fmt;
use std::io::Cursor;

use ::image::{ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::wire::Blob;

/// The eight bytes every PNG starts with.
pub const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

/// Longest side of a thumbnail, in pixels: twice the panel card's width.
pub const THUMBNAIL_SIDE: u32 = 256;

/// Largest width or height Pasta decodes.
const MAX_SIDE: u32 = 16_384;

/// Most memory one decode may allocate: an 8K × 8K RGBA image.
const MAX_DECODE_BYTES: u64 = 256 * 1024 * 1024;

/// The width and height from a PNG's header, without decoding it. `None` if
/// `png` isn't a PNG or its header is malformed.
pub fn png_dimensions(png: &[u8]) -> Option<(u32, u32)> {
    // Signature, then the IHDR chunk: length (13), type, width, height.
    if png.len() < 24 || png[..8] != PNG_SIGNATURE || &png[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes(png[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(png[20..24].try_into().ok()?);
    (width > 0 && height > 0).then_some((width, height))
}

/// What the history and the UI show of an image, without the image itself.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageInfo {
    pub width: u32,
    pub height: u32,
    /// Size of the full PNG.
    pub bytes: usize,
    /// A PNG at most [`THUMBNAIL_SIDE`] pixels on its longest side. `None`
    /// when the image was too big to decode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<Blob>,
}

impl ImageInfo {
    /// Reads the header and makes a thumbnail. `None` if `png` isn't a PNG.
    /// Decoding takes time (tens of milliseconds for a screenshot): call it
    /// off the async runtime.
    pub fn of(png: &[u8]) -> Option<Self> {
        let (width, height) = png_dimensions(png)?;
        Some(Self { width, height, bytes: png.len(), thumbnail: thumbnail(png, THUMBNAIL_SIDE).map(Blob) })
    }
}

impl Drop for ImageInfo {
    fn drop(&mut self) {
        if let Some(thumbnail) = &mut self.thumbnail {
            thumbnail.0.zeroize();
        }
    }
}

impl fmt::Debug for ImageInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImageInfo")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("bytes", &self.bytes)
            .field("thumbnail_bytes", &self.thumbnail.as_ref().map(|thumbnail| thumbnail.0.len()))
            .finish()
    }
}

/// Limits for every decode: [`MAX_SIDE`] and [`MAX_DECODE_BYTES`].
pub fn decode_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    limits
}

/// Whether an image of this size is within the decode limits as RGBA, for
/// adapters that convert with the OS's own decoder (macOS TIFF, #61).
pub fn fits_decode_limits(width: u64, height: u64) -> bool {
    let side = u64::from(MAX_SIDE);
    width > 0
        && height > 0
        && width <= side
        && height <= side
        && width.saturating_mul(height).saturating_mul(4) <= MAX_DECODE_BYTES
}

/// A PNG of `png` scaled to fit `max_side`, keeping its aspect ratio; small
/// images are only re-encoded. `None` if it doesn't decode within the limits.
pub fn thumbnail(png: &[u8], max_side: u32) -> Option<Vec<u8>> {
    let mut reader = ImageReader::with_format(Cursor::new(png), ImageFormat::Png);
    reader.limits(decode_limits());
    let image = reader.decode().ok()?;
    let small = if image.width() <= max_side && image.height() <= max_side {
        image.to_rgba8()
    } else {
        image.thumbnail(max_side, max_side).into_rgba8()
    };
    // The full-size pixels are clipboard content too.
    image.into_bytes().zeroize();
    let mut out = Cursor::new(Vec::new());
    let encoded = small.write_to(&mut out, ImageFormat::Png);
    small.into_raw().zeroize();
    encoded.ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use ::image::{Rgba, RgbaImage};

    use super::*;

    pub(crate) fn png(width: u32, height: u32) -> Vec<u8> {
        let image = RgbaImage::from_fn(width, height, |x, y| Rgba([x as u8, y as u8, 0x80, 0xff]));
        let mut out = Cursor::new(Vec::new());
        image.write_to(&mut out, ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn reads_dimensions_from_the_header() {
        assert_eq!(png_dimensions(&png(3, 2)), Some((3, 2)));
        assert_eq!(png_dimensions(b"not a png at all, really not"), None);
        assert_eq!(png_dimensions(&png(3, 2)[..20]), None, "truncated header");
        let mut zero = png(3, 2);
        zero[16..20].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(png_dimensions(&zero), None, "zero width");
    }

    #[test]
    fn thumbnails_keep_the_aspect_ratio_and_fit_the_box() {
        let info = ImageInfo::of(&png(1024, 512)).unwrap();
        assert_eq!((info.width, info.height), (1024, 512));
        let thumbnail = info.thumbnail.as_ref().unwrap();
        assert_eq!(png_dimensions(&thumbnail.0), Some((256, 128)));

        // Small images aren't scaled up.
        let small = ImageInfo::of(&png(40, 30)).unwrap();
        assert_eq!(png_dimensions(&small.thumbnail.as_ref().unwrap().0), Some((40, 30)));
    }

    #[test]
    fn decode_limits_cover_sides_and_memory() {
        assert!(fits_decode_limits(1920, 1080));
        assert!(fits_decode_limits(8192, 8192), "exactly 256 MiB of RGBA");
        assert!(!fits_decode_limits(8192, 8193));
        assert!(!fits_decode_limits(16_385, 1), "too wide");
        assert!(!fits_decode_limits(0, 10));
    }

    #[test]
    fn a_header_that_lies_gets_no_thumbnail() {
        // Claims 100 000 × 100 000 pixels: the header reads, the decode is refused.
        let mut huge = png(4, 4);
        huge[16..20].copy_from_slice(&100_000u32.to_be_bytes());
        huge[20..24].copy_from_slice(&100_000u32.to_be_bytes());
        let info = ImageInfo::of(&huge).unwrap();
        assert_eq!((info.width, info.height), (100_000, 100_000));
        assert!(info.thumbnail.is_none());
        assert!(ImageInfo::of(b"\x89PNG but not really").is_none());
    }

    #[test]
    fn debug_shows_sizes_only() {
        let info = ImageInfo::of(&png(8, 8)).unwrap();
        let debug = format!("{info:?}");
        assert!(debug.contains("width: 8") && debug.contains("thumbnail_bytes: Some("), "{debug}");
    }
}

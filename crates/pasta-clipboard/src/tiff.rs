//! A size check for copied TIFFs before AppKit decodes them (macOS, #61).

use std::io::Cursor;

use image::ImageDecoder;
use image::codecs::tiff::TiffDecoder;

/// Whether `tiff` is within [`pasta_core::image::decode_limits`], from its
/// header alone. AppKit decodes as soon as it's handed the data, so the check
/// comes first: the decoded size at the TIFF's own depth (16-bit RGBA or CMYK
/// is 8 bytes a pixel), and as RGBA8 for the PNG. Headers this can't read are refused.
pub(crate) fn within_limits(tiff: &[u8]) -> bool {
    let Ok(decoder) = TiffDecoder::new(Cursor::new(tiff)) else {
        return false;
    };
    let (width, height) = decoder.dimensions();
    // `total_bytes` counts the converted pixels (CMYK16 as RGB16); the source can be bigger.
    let source_bytes = (u64::from(width) * u64::from(height))
        .saturating_mul(u64::from(decoder.original_color_type().bits_per_pixel()).div_ceil(8));
    let mut limits = pasta_core::image::decode_limits();
    limits.check_dimensions(width, height).is_ok()
        && limits.reserve(decoder.total_bytes().max(source_bytes)).is_ok()
        && pasta_core::image::fits_decode_limits(width.into(), height.into())
}

#[cfg(test)]
mod tests {
    use image::{ExtendedColorType, ImageEncoder};

    use super::*;

    fn tiff(width: u32, height: u32, color: ExtendedColorType, bytes_per_pixel: usize) -> Vec<u8> {
        let pixels = vec![0x7f; width as usize * height as usize * bytes_per_pixel];
        let mut out = Cursor::new(Vec::new());
        image::codecs::tiff::TiffEncoder::new(&mut out).write_image(&pixels, width, height, color).unwrap();
        out.into_inner()
    }

    /// The header says how big the image is; these patch it to claim more.
    fn claim(tiff: Vec<u8>, width: u32, height: u32) -> Vec<u8> {
        patch(tiff, &[(256, width), (257, height)])
    }

    /// Sets these tags of the first IFD to new values.
    fn patch(mut tiff: Vec<u8>, tags: &[(u16, u32)]) -> Vec<u8> {
        // Little-endian TIFF: the first IFD's entries are 12 bytes each, tag, type, count, value.
        let ifd = u32::from_le_bytes(tiff[4..8].try_into().unwrap()) as usize;
        let entries = u16::from_le_bytes(tiff[ifd..ifd + 2].try_into().unwrap()) as usize;
        for n in 0..entries {
            let entry = ifd + 2 + n * 12;
            let tag = u16::from_le_bytes(tiff[entry..entry + 2].try_into().unwrap());
            let kind = u16::from_le_bytes(tiff[entry + 2..entry + 4].try_into().unwrap());
            let Some(&(_, value)) = tags.iter().find(|(wanted, _)| *wanted == tag) else { continue };
            match kind {
                3 => tiff[entry + 8..entry + 10].copy_from_slice(&(value as u16).to_le_bytes()),
                _ => tiff[entry + 8..entry + 12].copy_from_slice(&value.to_le_bytes()),
            }
        }
        tiff
    }

    #[test]
    fn accepts_ordinary_images() {
        assert!(within_limits(&tiff(64, 48, ExtendedColorType::Rgba8, 4)));
        assert!(within_limits(&tiff(64, 48, ExtendedColorType::Rgb8, 3)));
    }

    #[test]
    fn refuses_images_over_the_limits() {
        // 8192² is exactly the limit as RGBA8, and twice it at 16 bits a channel.
        let rgba8 = claim(tiff(2, 2, ExtendedColorType::Rgba8, 4), 8192, 8192);
        assert!(within_limits(&rgba8));
        let rgba16 = claim(tiff(2, 2, ExtendedColorType::Rgba16, 8), 8192, 8192);
        assert!(!within_limits(&rgba16), "512 MiB of pixels");
        assert!(!within_limits(&claim(tiff(2, 2, ExtendedColorType::Rgb8, 3), 16_385, 2)), "too wide");
        assert!(!within_limits(b"II*\0 not really"));
    }

    #[test]
    fn counts_cmyk_at_its_own_depth() {
        // RGBA16 relabelled as CMYK (photometric 5): read as RGB16, but 8 bytes a pixel to decode.
        let cmyk16 = patch(tiff(2, 2, ExtendedColorType::Rgba16, 8), &[(262, 5)]);
        let decoder = TiffDecoder::new(Cursor::new(&cmyk16)).unwrap();
        assert_eq!(decoder.original_color_type(), ExtendedColorType::Cmyk16);
        assert!(within_limits(&cmyk16));
        // 8192 × 5000: 234 MiB as RGB16, 312 MiB as CMYK16.
        assert!(!within_limits(&claim(cmyk16, 8192, 5000)));
    }
}

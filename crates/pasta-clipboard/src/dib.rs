//! Windows device-independent bitmaps (`CF_DIB`) to PNG (#61).

use std::io::Cursor;

use image::codecs::bmp::BmpDecoder;
use image::{DynamicImage, ImageDecoder, ImageFormat};
use zeroize::Zeroize;

/// A `CF_DIB` (a `BITMAPINFOHEADER`, colour table and pixels, without the
/// file header) as PNG. `None` if it doesn't decode within
/// [`pasta_core::image::decode_limits`].
pub(crate) fn to_png(dib: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = BmpDecoder::new_without_file_header(Cursor::new(dib)).ok()?;
    // `from_decoder` allocates the pixels without checking `max_alloc`, so reserve them here,
    // before a header that claims a huge bitmap gets its buffer.
    let mut limits = pasta_core::image::decode_limits();
    limits.reserve(decoder.total_bytes()).ok()?;
    decoder.set_limits(limits).ok()?;
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    // Some apps leave the alpha byte of 32-bit bitmaps at 0: show those opaque, not invisible.
    if let DynamicImage::ImageRgba8(pixels) = &mut image
        && pixels.pixels().all(|pixel| pixel.0[3] == 0)
    {
        pixels.pixels_mut().for_each(|pixel| pixel.0[3] = 0xff);
    }
    let mut out = Cursor::new(Vec::new());
    let encoded = image.write_to(&mut out, ImageFormat::Png);
    image.into_bytes().zeroize();
    encoded.ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A bottom-up 24-bit `CF_DIB` of `width` × `height` filled with one BGR colour.
    fn dib(width: u32, height: u32, bgr: [u8; 3]) -> Vec<u8> {
        let row = (width * 3).div_ceil(4) * 4;
        let mut out = Vec::new();
        out.extend_from_slice(&40u32.to_le_bytes()); // biSize
        out.extend_from_slice(&(width as i32).to_le_bytes());
        out.extend_from_slice(&(height as i32).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&24u16.to_le_bytes()); // bit count
        out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        out.extend_from_slice(&(row * height).to_le_bytes());
        out.extend_from_slice(&[0; 16]); // resolution, colours used, important
        for _ in 0..height {
            let mut line: Vec<u8> = (0..width).flat_map(|_| bgr).collect();
            line.resize(row as usize, 0);
            out.extend_from_slice(&line);
        }
        out
    }

    #[test]
    fn converts_a_24_bit_dib() {
        let png = to_png(&dib(5, 3, [0x10, 0x20, 0x30])).unwrap();
        assert_eq!(pasta_core::image::png_dimensions(&png), Some((5, 3)));
        let decoded = image::load_from_memory_with_format(&png, ImageFormat::Png).unwrap().into_rgb8();
        assert_eq!(decoded.get_pixel(4, 2).0, [0x30, 0x20, 0x10], "BGR in the DIB, RGB in the PNG");
    }

    #[test]
    fn refuses_garbage_and_lying_headers() {
        assert!(to_png(b"not a bitmap").is_none());
        let mut huge = dib(2, 2, [0; 3]);
        huge[4..8].copy_from_slice(&100_000i32.to_le_bytes());
        huge[8..12].copy_from_slice(&100_000i32.to_le_bytes());
        assert!(to_png(&huge).is_none());
        // Within the side limit but 768 MiB of pixels: refused before allocating them.
        let mut big = dib(2, 2, [0; 3]);
        big[4..8].copy_from_slice(&16_384i32.to_le_bytes());
        big[8..12].copy_from_slice(&16_384i32.to_le_bytes());
        assert!(to_png(&big).is_none());
    }
}

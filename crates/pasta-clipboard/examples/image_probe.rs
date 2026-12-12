//! Exercises this OS's adapter with images (#61) against the real clipboard.
//!
//! `cargo run -p pasta-clipboard --example image_probe -- watch [seconds]`
//! reports each copy's image size and dimensions; `-- write [keep]` writes a
//! generated 320 × 200 PNG, checks the watcher doesn't report it back, and
//! expires it again unless `keep` is given (so other tools can inspect it).
//! Prints sizes, dimensions and hashes, never clipboard content.

#![allow(clippy::print_stdout)]

use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use image::{ImageFormat, Rgba, RgbaImage};
use pasta_core::clip::Flavors;
use pasta_core::image::png_dimensions;

fn main() {
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap_or_else(|| "watch".to_owned());
    let arg = args.next();

    let adapter = match pasta_clipboard::system() {
        Ok(adapter) => adapter,
        Err(err) => return println!("no clipboard adapter: {err}"),
    };
    println!("supports images: {}", adapter.supports_images());

    let seen = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&seen);
    let watch = adapter.watch(Box::new(move |copy| {
        counter.fetch_add(1, Ordering::SeqCst);
        let dims = copy.flavors.png.as_ref().and_then(|png| png_dimensions(&png.0));
        let app = copy.source_app.map(|app| app.id).unwrap_or_else(|| "unknown".into());
        println!("copy: {:?} png_dims={dims:?} hash={} from {app}", copy.flavors, copy.flavors.content_hash());
    }));
    let _watch = match watch {
        Ok(watch) => watch,
        Err(err) => return println!("watch failed: {err}"),
    };

    if mode == "write" {
        let image = RgbaImage::from_fn(320, 200, |x, y| Rgba([(x % 256) as u8, (y % 256) as u8, 0x80, 0xff]));
        let mut png = Cursor::new(Vec::new());
        image.write_to(&mut png, ImageFormat::Png).expect("encode a PNG");
        let flavors = Flavors::image(png.into_inner());
        println!("writing {} PNG bytes, hash={}", flavors.image_len(), flavors.content_hash());
        let started = Instant::now();
        match adapter.write(uuid::Uuid::new_v4(), &flavors) {
            Ok(receipt) => {
                println!(
                    "wrote image in {} ms: history entry found={} change_count={:?}",
                    started.elapsed().as_millis(),
                    receipt.history_id.is_some(),
                    receipt.change_count
                );
                std::thread::sleep(Duration::from_secs(2));
                println!("own write reported back as a copy: {}", seen.load(Ordering::SeqCst) > 0);
                if arg.as_deref() == Some("keep") {
                    println!("left the image on the clipboard");
                } else {
                    match adapter.expire(&receipt) {
                        Ok(()) => println!("expired the image"),
                        Err(err) => println!("expire failed: {err}"),
                    }
                }
            }
            Err(err) => println!("write failed: {err}"),
        }
    } else {
        let seconds: u64 = arg.and_then(|s| s.parse().ok()).unwrap_or(30);
        println!("watching for {seconds}s; copy an image");
        std::thread::sleep(Duration::from_secs(seconds));
    }
    println!("copies seen: {}", seen.load(Ordering::SeqCst));
}

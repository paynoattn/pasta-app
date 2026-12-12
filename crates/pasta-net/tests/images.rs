//! Image sync over the wire (#61, ADR 0018): an item with an image travels as
//! `clip_part`s to peers that announced the `image` capability, the text-only
//! version (or nothing) to the others, and the receiver enforces its own limit.

mod common;

use std::time::Duration;

use common::{Peer, PeerBuilder, dial_via, settle, sync_members, within};
use pasta_core::clip::Flavors;
use pasta_core::wire::Blob;

/// A PNG header for 640 × 480 padded with junk to `len` bytes: enough for the
/// wire's signature and IHDR checks, small enough to make quickly.
fn fake_png(len: usize) -> Vec<u8> {
    let mut png = pasta_core::image::PNG_SIGNATURE.to_vec();
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&640u32.to_be_bytes());
    png.extend_from_slice(&480u32.to_be_bytes());
    png.resize(len.max(png.len()), 0x5a);
    png
}

/// A dials B and B dials nobody. When both dial, one connection replaces the other and can
/// drop an item already sent on it; one connection keeps these tests about images.
async fn connect(a: &Peer, b: &Peer) {
    sync_members(&[a, b]).await;
    dial_via(a, b.addr, b);
    a.wait_connected(1).await;
    b.wait_connected(1).await;
}

#[tokio::test]
async fn image_copies_arrive_intact_in_parts() {
    let a = Peer::start("a").await;
    let b = Peer::start("b").await;
    connect(&a, &b).await;

    // 600 KiB serialises to several 192 KiB parts, each sealed on its own.
    let png = fake_png(600 * 1024);
    assert!(png.len() > 192 * 1024, "the fixture must need more than one part");
    a.clipboard.copy_flavors(Flavors::image(png.clone()));
    let flavors = within(async {
        loop {
            if let Some(flavors) = b.clipboard.writes().pop() {
                return flavors;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    let received = flavors.png.as_ref().expect("the image arrived");
    assert_eq!(received.0, png, "the same PNG bytes arrived");
    assert_eq!(flavors.plain, "");
    assert!(flavors.html.is_none() && flavors.rtf.is_none(), "an image travels alone");
}

#[tokio::test]
async fn a_peer_without_images_gets_the_text_and_no_image_only_items() {
    let a = Peer::start("a").await;
    let b = PeerBuilder::new("b").without_images().start().await;
    connect(&a, &b).await;

    // Image with text: B takes the text, without the image.
    a.clipboard.copy_flavors(Flavors { plain: "caption".into(), html: None, rtf: None, png: Some(Blob(fake_png(64))) });
    assert_eq!(b.wait_writes(1).await, ["caption"]);
    assert!(b.clipboard.writes()[0].png.is_none(), "no image reaches a peer without the capability");

    // Image only: there is nothing left for B, so nothing arrives.
    a.clipboard.copy_flavors(Flavors::image(fake_png(64)));
    settle().await;
    assert_eq!(b.clipboard.writes().len(), 1, "an image-only copy doesn't arrive");

    // Frames keep their order, so a later copy arriving proves the image never will.
    a.clipboard.copy("still syncing");
    assert_eq!(b.wait_writes(2).await, ["caption", "still syncing"]);
}

#[tokio::test]
async fn an_image_over_the_receivers_limit_is_not_applied() {
    let a = Peer::start("a").await;
    let b = PeerBuilder::new("b").max_image_bytes(64 * 1024).start().await;
    connect(&a, &b).await;

    // Within A's 10 MiB, over B's 64 KiB: B reassembles it, refuses it, and stays connected.
    a.clipboard.copy_flavors(Flavors::image(fake_png(600 * 1024)));
    settle().await;
    assert!(b.clipboard.writes().is_empty());

    // The next item still arrives on the same connection, after the refused one.
    a.clipboard.copy("still here");
    assert_eq!(b.wait_writes(1).await, ["still here"]);
    b.wait_connected(1).await;
}

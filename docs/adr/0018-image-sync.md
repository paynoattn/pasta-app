# 0018. Image sync: PNG on the wire, sent in parts to peers that can take it

- Status: Accepted
- Date: 2026-12-12
- Issue: #61

## Context

v1 synced only text. Copied images are usually bigger than the 1 MiB item limit: a retina
screenshot is often several megabytes as PNG. They also come in a different format on
each OS: macOS uses TIFF (sometimes PNG), Windows uses `CF_DIB` (some apps add a registered
`PNG` format), and Wayland uses `image/png`. Older builds, and adapters that can't put
an image on their clipboard yet, must keep working with peers that send images.

## Decision

**Format.** Every image travels as PNG, in a new `image/png` flavor of `Flavors`. Text
flavors stay as they were, and older builds ignore the unknown key. Adapters convert on
the way in and offer the platform's formats on the way out. On Windows, a `CF_DIB` copy
is converted with the `image` crate, and the app's own `PNG` is taken when it offers one.
Writes use a WinRT bitmap plus `PNG`.

**What counts as an image.** A copy is an image only when it has no text. Office and other
apps also offer a picture of copied text, and that picture must not turn text copies into
images.

**Hash.** An item with an image hashes as SHA-256 of `pasta/image/png\0` followed by its
PNG bytes. Text items hash as before, so older peers still agree on them. Formats change
on the way through Win+V and Universal Clipboard, so the hash isn't a reliable echo guard
for images. The adapters' own-write markers (owner process on Windows) are the guard.

**Limits.** Images have their own limit, `max_image_bytes`, 10 MiB of PNG by default. Text
keeps its 1 MiB limit. An image over the limit is dropped; text that came with it is still
sent, and an item with nothing left is not. Receivers check both limits, that the
image is a PNG (signature and `IHDR`), and the hash. They decode only for thumbnails, at
most 16384 px a side and 256 MiB of pixels.

**Transfer.** An item with an image is serialised and split into `clip_part` messages of
at most 192 KiB. Each part is sealed in its own `encrypted` envelope, so it gets its own
nonce, replay check and ack. The frame limit never drops below 512 KiB, so a part fits
however small the text limit is, and each part sends within the 5 s send timeout. A
transfer is enqueued for a peer only if queue slots for all of its parts can be reserved
at once. The receiver reassembles per connection and enforces these limits:

- parts in order;
- at most 2 transfers at once;
- 60 s between parts;
- at most `Limits::max_assembled_bytes` per transfer.

The reassembled `clip` is validated like any other.

**Who gets images.** Builds whose clipboard adapter can write images announce the `image`
capability in their `hello`. A peer that doesn't announce it gets the item without its
image, with the text's hash, or nothing if there was no text. Older builds therefore never
see a `clip_part` (which they couldn't decode). The receiving engine also drops images when
**Sync images** is off or its adapter can't take them.

**Storage.** In the Mac history, the PNG is sealed in its own `image` column (migration 3).
The sealed row value carries only the image's size and a thumbnail of at most 256 px, so
listing and searching never decrypt full images. The in-memory recent list on Windows and
Linux seals the image apart from the rest too. It keeps at most 32 MiB of images and drops
the oldest image items beyond that.

**Rollout.** This change gives Windows image support. macOS (TIFF/PNG pasteboard types)
and KDE (`image/png` over data-control) follow in a separate change, so that they can be
tested on those machines. Until then they don't announce `image` and receive only the text
of items.

## Consequences

- Screenshots and copied pictures sync between Windows machines now, and to macOS and KDE
  once their adapters land, with no protocol change needed.
- Images use about 2.4× their size on the wire, because they are base64-encoded three times:
  the PNG inside the clip's JSON, each part's bytes, and the ciphertext. Binary frames would
  save this, but every message would need two encodings.
- A database migrated to schema 3 is refused by older builds (`TooNew`), as with any
  migration.
- Re-picking an image from Win+V history re-encodes it. If Windows doesn't keep Pasta's
  owner marker, the image counts as a new copy and is sent again: an image's hash
  can't detect that echo the way a text hash does.
- Win+V entries for images are matched by "newest entry with a bitmap that wasn't there
  before", not by content. If anything is copied before the entry appears, Pasta doesn't
  track one, so expiry can't delete the user's own image.
- All parts are sealed when the item is sent, so every part must arrive within the 5-minute
  replay window. A 10 MiB image needs roughly 0.7 Mbit/s to make it. On a slower link the late
  parts are dropped as stale and the item isn't applied: nothing breaks, it just doesn't arrive.

## Update 2026-12-12: macOS and KDE

The second change adds the macOS and KDE adapters. Their builds announce `image`.

- **macOS** takes `public.png` as it is and converts `public.tiff` with AppKit's
  `NSBitmapImageRep`. Preview, Safari and most Cocoa apps put up TIFF. Sizes beyond the
  decode limits are skipped before converting. Writes offer `public.png` only, not TIFF
  as well: modern apps read PNG, and a TIFF of a large screenshot would be tens of
  megabytes. An app that reads only TIFF can't paste a received image.
- **KDE** reads and offers `image/png` over data-control. Klipper keeps images and
  re-encodes them, so picking one again from its history can send it once more, as with
  Win+V.

The rule that a copy is an image only when it has no text applies on both. A file copied
in Finder syncs its name, not its icon. LibreOffice's picture of copied cells stays text.

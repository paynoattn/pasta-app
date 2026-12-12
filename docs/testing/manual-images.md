# Manual test plan: image sync (#61)

Run on real hardware next to the automated tests (`pnpm check`), with the devices on one
tailnet, all on a build with image sync. Copy only throwaway images. ADR 0018 describes
the design.

`cargo run -p pasta-clipboard --example image_probe -- watch` and `-- write` exercise the
adapter on its own. They print sizes, dimensions and hashes only.

## Windows (#61)

- [ ] Take a screenshot with Win+Shift+S (or PrintScreen). It arrives on the other PC:
      paste it into Paint and into a chat app.
- [ ] Copy an image in a browser (right click › Copy image). It arrives with its
      transparency; paste it into an app that keeps alpha.
- [ ] Copy text from Word or Excel. It arrives as text, not as a picture of the text.
- [ ] The received image is in Win+V. With an expiry set, it leaves Win+V and the
      clipboard when the expiry runs out.
- [ ] The tray flyout shows the received image as a thumbnail with its size
      ("Image · 1920 × 1080"). Clicking the image copies it again.
- [ ] Settings › Clipboard › **Sync images** off: images neither go out nor come in, and
      text still syncs. Turn it back on.
- [ ] Copy an image bigger than 10 MiB as PNG (a large photo). It isn't sent, and nothing
      else breaks.
- [ ] A PC on an older build gets only the text of an item that has an image, and nothing
      for an image alone. Its log shows no errors.
- [ ] The logs on both PCs show image sizes and hashes, never content.

## macOS (#61)

With a Mac and a Windows PC (or a KDE machine) on one tailnet.

- [ ] Take a screenshot to the clipboard (⌃⇧⌘4). It arrives on the other device.
- [ ] Copy an image in Preview, and one in Safari (right click › Copy Image): both put up
      TIFF. Each arrives as a PNG with the right size and colours.
- [ ] Copy a file in Finder. Its name syncs as text, not its icon as an image.
- [ ] An image copied on the other device arrives on the Mac: paste it into Notes, Pages,
      Preview (File › New from Clipboard) and a chat app.
- [ ] The ⇧⌘V panel shows image items as thumbnails with "W × H · size", the **Images**
      filter shows only them, and ↩ pastes the full image into the app in front.
- [ ] The menu bar popover shows the received image as a thumbnail.
- [ ] With an expiry set, a received image leaves the clipboard when it runs out (if
      nothing was copied since).
- [ ] Settings › Clipboard › **Sync images** off: images neither go out nor come in, and
      text still syncs. Turn it back on.
- [ ] Copying an image doesn't raise CPU while idle; `image_probe watch` shows one copy
      per image.

## KDE Plasma (#61)

With a KDE machine and another device on one tailnet.

- [ ] Take a screenshot with Spectacle and copy it to the clipboard. It arrives on the
      other device.
- [ ] Copy an image in Firefox (right click › Copy Image) and one in Dolphin's image
      preview or Gwenview. Each arrives with the right size.
- [ ] Copy text from LibreOffice Writer or Calc (it also offers a picture of the text). It
      arrives as text.
- [ ] An image copied on the other device can be pasted into Gwenview, LibreOffice and a
      chat app. It shows up in Klipper's history.
- [ ] Picking the received image again from Klipper doesn't loop between the devices (it
      may be sent once more, since Klipper re-encodes it).
- [ ] The tray flyout shows the received image as a thumbnail.
- [ ] Settings › Clipboard › **Sync images** off: images neither go out nor come in.
- [ ] With an expiry set, a received image leaves the clipboard when it runs out.

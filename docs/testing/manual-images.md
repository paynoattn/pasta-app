# Manual test plan: image sync (#61)

Run on real hardware next to the automated tests (`pnpm check`), with two Windows PCs on
one tailnet, both on a build with image sync. Copy only throwaway images. ADR 0018
describes the design. macOS and KDE have their own steps, added with their adapters.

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

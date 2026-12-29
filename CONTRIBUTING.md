# Contributing to PSR

Bug reports, ideas and code are all welcome.

## Report a bug or suggest a feature

[Open an issue](https://github.com/VikramDevadiga/FreeSR/issues). For a bug, include:

- your Windows version and PSR version (shown at the bottom of **Settings → General**)
- what you were recording (full screen, window or region) and the output format
- what you did, what you expected and what happened

Check screenshots and recordings for private information before you attach them.

## Set up the project

You need Windows, Git and Node.js.

```bash
git clone https://github.com/VikramDevadiga/FreeSR.git
cd FreeSR
npm install
npm start
```

If recordings are saved as raw `.flv` files, npm skipped the ffmpeg download. Run `node node_modules/ffmpeg-static/install.js` once.

The README's [How it works](README.md#how-it-works) section explains the recording pipeline and where each part of the code lives. The website is a single file, `website/index.html`.

## Send a change

1. Fork the repo and create a branch.
2. Keep the change to one fix or feature. For anything large, open an issue first so we can agree on the approach.
3. Match the style of the code around it. The app is plain JavaScript, with no framework or build step.
4. Run the self-test. It briefly records your screen and replaces what is on your clipboard:

   ```bash
   npm run selftest -- --selftest-out=C:\path\to\folder
   ```

   Check that `report.json` in that folder has no `error` and that every recording says `"ok": true`.
5. Open a pull request that says what changed and how you tested it.

By contributing, you agree that your work is released under the [MIT License](LICENSE).

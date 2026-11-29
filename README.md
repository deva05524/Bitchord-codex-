# BitChord Muzo Lossless add-on

A Node.js add-on with no package dependencies. Search uses Muzo's YouTube Music catalogue. The add-on serves FLAC through short-lived media URLs with Range support and keeps the Muzo key server-side. The add-on endpoint is public. Anyone with its address can use its search and playback routes and consume your Muzo quota.

## Update the existing Render service

1. Extract the ZIP and replace the files at the root of the GitHub repository connected to Render. Include the two dotfiles. Keep the start command as `npm start`.
2. In the Render service's **Environment** tab, set `MUZO_API_KEY` to your replacement Muzo key. Keep your existing `ID_SECRET`, or generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Save and deploy.
3. The default `MUZO_BASE_URL` is `https://data.kouzu.in`. Update that variable if your service already has a different value. Render supplies the public URL automatically.
4. Open [the manifest](https://deva-assignment.onrender.com/manifest.json). If you see the Muzo Lossless JSON, add that URL under **BitChord → Settings → Sources → Add an addon**. Then go to the Addons search tab and play a track to check FLAC playback. The manifest confirms startup only.

## Run locally

Use Node.js 20.12 or newer. Copy `.env.example` to `.env`, fill in the key and signing secret, and run `node --env-file=.env server.js`.

[Muzo API](https://data.kouzu.in/) · [BitChord add-on protocol](https://bitchord.kushagrasingh.in/docs)


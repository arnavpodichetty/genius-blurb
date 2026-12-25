# Genius Blurb

A [Spicetify](https://spicetify.app) extension that brings Genius into Spotify desktop: what a song is about, what each lyric means as it plays, and the facts behind the track.

![Genius Blurb](images/screenshot.png)

![Sharing a song as an image](images/share-screenshot.png)

## What it does

- **About this song**: the song's description from Genius.
- **Now playing**: while the song plays, the annotation for the current lyric line appears at the top of the panel.
- **Song facts**: the album, EP or single the song is from, release date, producers, writers, and links to the song on YouTube or SoundCloud.
- **Samples & interpolations**: songs this track samples, covers or remixes, and songs that sample it.
- **Share as an image**: turn the description or any annotation into a card or a 9:16 story image, with colors from the album art.

The panel follows the song you're playing, and it's tinted with the colors of the album art. You can resize it by dragging its top edge, left edge, or top-left corner. Double-click the corner to reset the size. You can also select text in the panel and copy it with Ctrl+C (Cmd+C on macOS) or a right-click.

## Install

**From the Marketplace:** search for "Genius Blurb" in the Spicetify Marketplace.

**Manually:**

```sh
cp geniusBlurb.js "$(spicetify path userdata)/Extensions/"
spicetify config extensions geniusBlurb.js
spicetify apply
```

## Setup

Genius Blurb needs a free Genius API token.

1. Click the Genius logo in the playbar, next to the lyrics button.

   ![The Genius button in the playbar](images/playbar-screenshot.png)

2. Create a token at [genius.com/api-clients](https://genius.com/api-clients). Make a new API client, then click **Generate Access Token**.
3. In the panel, click **Set up API token**, paste the token, and click **Save**. It's stored only on your computer and only sent to Genius.

To change or remove the token later, click the key icon in the panel.

## Notes

- Not every song has a Genius page, a description, or annotations. The panel tells you when there's nothing to show.
- Live line annotations only work on songs with time-synced lyrics in Spotify. On other songs you still get the description and song facts.
- Genius annotations and Spotify's lyric lines don't always line up exactly, so the extension matches them by their words. Now and then a line shows a nearby annotation, or none.
- The extension searches Genius for the song's title and only uses a result credited to the same artist, so covers, translations and unrelated pages are skipped. Live and demo versions usually show the original song's page. The panel shows Genius's title for it, so you can tell if it picked the wrong song.
- Podcasts and audiobooks aren't looked up.
- This is an unofficial extension. It isn't affiliated with or endorsed by Genius or Spotify. "Genius" and the Genius logo are trademarks of Genius Media Group.

## License

MIT. See [LICENSE](LICENSE).

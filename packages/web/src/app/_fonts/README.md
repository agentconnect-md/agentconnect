# Geist and Geist Mono

The console's fonts, served from its own build (`../fonts.css`) so no page waits on Google to paint.
Licensed under the SIL Open Font License 1.1 (`OFL.txt`, the same text for both families).

They are Google Fonts' own files: Geist v5 and Geist Mono v6, one variable woff2 per script covering every
weight, fetched on 2026-12-07 from the stylesheet the console used to import:

```
https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600;700&family=Geist+Mono:wght@400;500;600&display=swap
```

requested with a current Chrome user agent
(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36`):
Google serves other bytes to other browsers under the same version. To update, fetch that stylesheet the same
way, take every `@font-face` it lists (one file per script; the weights share it), and keep `../fonts.css`'s
rules in step with it: family, weight range, `font-display: swap` and `unicode-range`.

| File                               | Family     | Script       | SHA-256                                                            |
| ---------------------------------- | ---------- | ------------ | ------------------------------------------------------------------ |
| `geist-v5-cyrillic-ext.woff2`      | Geist      | cyrillic-ext | `b7a545bbb08256bd809f11cfe66d88da3e22d169ea4407737b1ef0ec1ed3d791` |
| `geist-v5-cyrillic.woff2`          | Geist      | cyrillic     | `6129fc8571c3e0cb0a4c41f5160c974a843b055009dc4ad8858bd808e18a2d86` |
| `geist-v5-vietnamese.woff2`        | Geist      | vietnamese   | `f689f638f29fff460a2d5749edb5d5c38d7bef0389f32032d871f23fc6ebb008` |
| `geist-v5-latin-ext.woff2`         | Geist      | latin-ext    | `58a6b173d5ca1dec92166ea3c6cb1a84a4144556d10928ac14e8e6b40e4787bd` |
| `geist-v5-latin.woff2`             | Geist      | latin        | `9b6f5ff45b278c744b5f379a2c4ecbaf858a842b8eaf82ac8d21b699ca16c608` |
| `geist-mono-v6-cyrillic-ext.woff2` | Geist Mono | cyrillic-ext | `e27f657e38d52887baa3b6b2f812bef93dfdd356f0810e40edd4ee284cc7e9f6` |
| `geist-mono-v6-cyrillic.woff2`     | Geist Mono | cyrillic     | `75b3bedbebc35f347c0ae3b416aa871941555357e7b0f83767eb5987875589ed` |
| `geist-mono-v6-symbols2.woff2`     | Geist Mono | symbols2     | `d67e4a94ba498635f764ddca7d1ec4271f5642f032eb24b426764480f66f8497` |
| `geist-mono-v6-vietnamese.woff2`   | Geist Mono | vietnamese   | `16e1d48b6dd29eb240aec5db36184eb182933c082cd43de7f35af686d58087d2` |
| `geist-mono-v6-latin-ext.woff2`    | Geist Mono | latin-ext    | `745994b5cd950ec201b66526375f057d540847cccfc70f4f24f5f571d26d3923` |
| `geist-mono-v6-latin.woff2`        | Geist Mono | latin        | `5f3d6ad60f29d6cb708414ec6887163d63bf197377ef5417d2483ff31ace6c3b` |

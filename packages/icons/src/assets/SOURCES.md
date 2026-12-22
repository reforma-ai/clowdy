# Browser and operating system icons

These local SVGs identify browsers and operating systems in analytics. They build through the existing `@clowdy/icons/assets` pack, which preserves colors. No runtime downloads are required. Files are maintained locally and are not managed by the Figma sync manifest.

## Browser Logos

Source: [alrra/browser-logos](https://github.com/alrra/browser-logos/tree/58881b84c4d73adc03c06fa2c275a7abee02d935), pinned to `58881b84c4d73adc03c06fa2c275a7abee02d935`.

| Local file | Upstream file |
| --- | --- |
| `browser-brave.svg` | `src/brave/brave.svg` |
| `browser-chromium.svg` | `src/chromium/chromium.svg` |
| `browser-vivaldi.svg` | `src/vivaldi/vivaldi.svg` |
| `browser-chrome.svg` | `src/chrome/chrome.svg` |
| `browser-edge.svg` | `src/edge/edge.svg` |
| `browser-firefox.svg` | `src/firefox/firefox.svg` |
| `browser-opera.svg` | `src/opera/opera.svg` |
| `browser-safari.svg` | `src/safari/safari.svg` |
| `browser-samsung-internet.svg` | `src/samsung-internet/samsung-internet.svg` |

Logos and trademarks belong to their respective owners. The collection's remaining material is MIT-licensed; see [LICENSE-browser-logos.txt](LICENSE-browser-logos.txt).

The Dia mark used by desktop browser settings is the official [site favicon](https://www.diabrowser.com/favicon-96x96.png), stored at `apps/desktop/src/renderer/features/browser/assets/dia.png`. Its trademark belongs to its owner.

## Simple Icons

Source: [Simple Icons 16.0.0](https://github.com/simple-icons/simple-icons/tree/16.0.0), released under CC0-1.0. `<title>` and `role` attributes were removed and brand fill colors applied; trademarks belong to their respective owners.

| Local file | Upstream file | Fill color |
| --- | --- | --- |
| `browser-arc.svg` | `icons/arc.svg` | `#C86076` |
| `os-almalinux.svg` | `icons/almalinux.svg` | `#0F4266` |
| `os-alpine.svg` | `icons/alpinelinux.svg` | `#0D597F` |
| `os-arch.svg` | `icons/archlinux.svg` | `#1793D1` |
| `os-kali.svg` | `icons/kalilinux.svg` | `#557C94` |
| `os-opensuse.svg` | `icons/opensuse.svg` | `#73BA25` |
| `os-pop.svg` | `icons/popos.svg` | `#48B9C7` |

## SuperTinyIcons

Source: [edent/SuperTinyIcons](https://github.com/edent/SuperTinyIcons/tree/d532b8a9e8a96ed5462f3813106f0b1e230249dc), pinned to `d532b8a9e8a96ed5462f3813106f0b1e230249dc`.

| Local file | Upstream file | Cropped viewBox |
| --- | --- | --- |
| `os-android.svg` | `images/svg/android.svg` | `74 116 360 212` |
| `os-centos.svg` | `images/svg/centos.svg` | `64 64 384 384` |
| `os-debian.svg` | `images/svg/debian.svg` | `80 40 350 432` |
| `os-fedora.svg` | `images/svg/fedora.svg` | `0 0 512 512` |
| `os-linux.svg` | `images/svg/linux.svg` | `80 32 352 416` |
| `os-linux-mint.svg` | `images/svg/linux_mint.svg` | `0 0 512 512` |
| `os-manjaro.svg` | `images/svg/manjaro.svg` | `102 102 308 308` |
| `os-nixos.svg` | `images/svg/nixos.svg` | `52 78 409 355` |
| `os-raspbian.svg` | `images/svg/raspberry_pi.svg` | `98 78 316 392` |
| `os-redhat.svg` | `images/svg/redhat.svg` | `72 116 368 280` |
| `os-ubuntu.svg` | `images/svg/ubuntu.svg` | `0 0 512 512` |
| `os-windows.svg` | `images/svg/windows.svg` | `96 96 320 320` |

MIT license: [LICENSE-supertinyicons.txt](LICENSE-supertinyicons.txt). The white canvas path and upstream accessibility labels were removed (Ubuntu and Linux Mint replace the full-bleed square canvas with a circular brand mark); the viewBox was cropped to the artwork so icons remain legible at 14 px on either theme. `os-raspbian.svg` prefixes its internal SVG ID with `clowdy-os-raspbian-`. The shared icon wrapper owns accessibility.

## Import normalization

The Edge and Firefox sources use `x` as an alias for the XLink namespace; it was renamed to the standard `xlink` alias before normalization so SVG reference rewriting and React both recognize it.

The original nine SVGs passed through the installed SVGO `prefixIds` plugin only, using `clowdy-<local filename without .svg>` as the prefix. This namespaces gradient, filter, clip, and class references when different logos appear together. The Brave and Vivaldi gradient IDs were likewise prefixed; Chromium needs no IDs. Geometry and colors are preserved. Do not run the ordinary monochrome icon optimization on these assets.

macOS and iOS reuse `Apple` from `@clowdy/icons/logo`. Chrome OS reuses the Chrome logo. Device icons reuse the existing `Desktop`, `Mobile`, and `Tablet` components.

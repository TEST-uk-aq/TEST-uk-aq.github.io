# Dark slate preview (TEST only)

The dark-mode experiment is isolated to pages bearing the `dark-preview` root
class. The normal site retains its current light-mode presentation.

## Routes

- `/dark-preview/`
- `/dark-preview/hex-map/`
- `/dark-preview/news/`
- `/dark-preview/sensors/`
- `/dark-preview/sensor-map/`
- `/dark-preview/who-guidelines/`
- `/dark-preview/wood-burning/`
- `/dark-preview/naei-data/`
- `/dark-preview/research/`
- `/dark-preview/blog/`
- `/dark-preview/resources/`
- `/dark-preview/contact.html`
- `/dark-preview/news-by-email/`

The dedicated livestream/broadcast and internal diagnostic pages are not part
of the ordinary website theme preview.

## Ownership and boundaries

Preview HTML shells are copies of normal-page markup, not independent data
applications. They use absolute first-party asset paths, share the original
scripts, stylesheet files, API/auth configuration and semantic chart rendering,
and load the scoped `css/dark-theme.css`. Keep these HTML snapshots in sync when
canonical markup changes. No environment-specific values or separate API
behaviour are present in the preview copies.

`preview-navigation.js` remaps same-origin links for supported page routes,
retaining fragments, query strings, normal browser behaviour, targets and
shared sidebar ownership. It sends legacy News email fragments to the preview
News by Email form without redirecting that form itself. Actual email links
and sharing destinations remain governed by their canonical implementation.

Blog cards in the optional preview index are populated by the same Pages build
generator from its one validated feed; first-party images and canonical social
share routes are not generated twice. The News by Email page uses the shared
deployment-injected subscription configuration. Preview pages are noindex.
The existing Pages workflow and asset hashing are unchanged.

The theme modifies neutral surfaces, controls, text, chart chrome and the
shared top-right circular logo size; it does not change observation values,
AQI/WHO classifications, marker colours, chart series or map tile providers.
Organisation and publisher artwork retains its source pixels. The larger
circular logo compensates for the white-disc border while retaining existing
light and homepage behaviour.

## TEST validation

After deployment, verify navigation between all preview routes, desktop and
mobile title/brand clearance, sidebar pin/drawer, data loading and interactions
for the map, station charts, WHO, NAEI and Wood Burning, Blog generated cards,
Resources/Contact, and the News by Email form. Check that light-mode routes
retain their original appearance. Do not treat successful deployment alone as
visual or operational acceptance.

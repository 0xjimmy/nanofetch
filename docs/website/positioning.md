# NanoFetch website concepts

These concepts describe the V1 draft. Label the examples **V1 preview** and **Sample data**. Keep the [ETHGlobal prototype](https://ethglobal.com/showcase/nanofetch-oex9o) separate.

## Who needs this?

Start with developers who need a field from a public API in a contract or app. A price makes the first example easy to check. A second example, such as an exchange's reported trading volume, shows why a developer might define a custom feed.

## Homepage options

| Screen | Headline | First task |
| --- | --- | --- |
| S1 Alpine Search | What data does your app need? | Search for a feed or enter a URL. |
| S2 Satellite | Public API data your app can verify. | Try a curated feed. |
| S3 Field Guide | Find a feed or build your own. | Browse categories in the open selector. |
| S4 Orbit | From a public API to your app. | Map a field to a result. |
| S5 Atlas | Choose a source. Get a result you can verify. | Inspect a sample result. |

Reuse the [original dish](assets/observatory.svg) and [mountain panorama](assets/mountains.svg). Preserve the dot spacing and the amber signal when adapting the ink for dark mode.

Compare how easily users can find a feed or enter a URL. Keep the main action clear of the illustration.

> Pick a feed or paste a public HTTPS URL. Choose the fields you need and get a structured result with a proof.

Put **Try a feed** and **Use my API** next to a sample response. Highlight the selected field. Show its value, unit and signing time. Let the reader inspect the proof. Keep the feed selected when they open the builder.

Use **NanoFetch — Canonical Layout & Components** as the sole style reference. Keep its NF-04 mark, nanofetch_ wordmark, full header, numbered rail and ruled sections.

Use the same layout in light and dark mode. Use the secondary surface for code and pricing panels. Use amber for the selected field. Reserve green for a successful check. Pair each state with a text label. On small screens, stack the source above the result.

## From a sample to an integration

Use **08 Docs / Quickstart** for documentation and **10 Builder / Guided** for onboarding. Keep the same receipt across Choose, Preview, Access and Integrate. Show custom field selection only on the public API path.

1. **Feeds.** Link **Feeds** to **Feed Collections**. Use the same search on the homepage and in the list and grid views. Group results by Crypto, FX, Stocks, Commodities, Weather and Other public data. Keep the custom feed action visible. Show the source beside each pair. Keep gateway stats here until they need a separate page. Rank by use only when counts and a time range are available.
2. **Feed detail.** Pair the feed name with its dithered symbol. Compare the full-width chart with a chart beside a receipt. Show saved observations in a chart and table. Leave gaps where data is missing. Show a table for text values. Let readers copy the feed ID, inspect the policy or select **Use this feed**.
3. **Builder.** Offer catalog feeds and, where permitted, custom public requests. Let users select fields from sample JSON. An optional assistant can suggest a policy. Show the extraction rules, types and units for review. Set the maximum age separately. Preview a sample before a paid call.
4. **Integration.** Show the access methods that the gateway enables. Explain the price before a user approves x402 or MPP. Separate the request snippet from the browser, Rust or Solidity verification example. Check the expected feed, profile and age. Handle replay before a state change.
5. **Docs.** Start with one working example. Cover calls, payments, policies, schemas, history, verification and self-hosting. List contract addresses by network only after deployment checks.

One proof covers one observation from one source. To compare prices, verify each result in the app. Check units and times before calculating the spread. The proof authenticates the observation. The source can still report an incorrect price.

## First pilot

Offer **Test your endpoint** after the example. Ask for a public URL, field, unit, maximum age and target app. Agree on one acceptance test. Track how many developers verify a first result in their own app. Keep GitHub, the demo and a contact link in the footer.

## Research

- [Notion pilot offer](https://app.notion.com/p/4399cc1ada9d8026b64bfb474d74cdcd) and [Stables plan](https://app.notion.com/p/4389cc1ada9d809e9512d864466e427f)
- [Gemini funding discussion](https://gemini.google.com/app/888e4ad089a67c42), [distribution plan](https://docs.google.com/document/d/1UyZVR9nEvW9mzwkm2kfJu8ZSKgeP1b1z5qnnlLD7mWQ/edit) and [pitch options](https://docs.google.com/document/d/1SGCchD8BMR8K3P31tKoZvFbwsHlwjlFhvY7dv4boa9E/edit)
- [Stitch design system and screens](https://stitch.google.com/projects/7398709230423548743)
- [V1 draft](../v1/README.md), [request policy](../v1/dsl-and-abi-spec.md) and [gateway](../v1/gateway-and-fleet-spec.md)

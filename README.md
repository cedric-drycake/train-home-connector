# train-home-connector

A small [MCP](https://modelcontextprotocol.io) connector, in one Cloudflare Worker file, for live Belgian trains and door-to-door public transport directions. It was written for personal use: a page that helps one person get home on their season ticket.

## Tools

| Tool | What it returns | Source |
|---|---|---|
| `trip` | Next train connections between two stations, with delays, platforms and changes | [iRail](https://irail.be) |
| `departures` | Live departure board of one station | iRail |
| `directions` | Door-to-door routes with walking, metro, tram, bus and train steps, between two addresses or `lat,lon` points | [Transitous](https://transitous.org) |

For train steps, the connector also looks up the train's stops on iRail. That gives:

- the train's full name as shown on the platform (origin – destination);
- the live delay and platform;
- whether the train calls at a chosen home station or at one of the 35 stations of the SNCB Brussels zone, and where that comes compared with your ride (`board`, `ride`, `alight`, `ahead`, `behind`).

Steps run by a transport company that your pass doesn't cover are flagged, so you know where you need your own ticket.

## Setup

1. Create a Cloudflare Worker and paste in `worker.js`.
2. Under **Settings → Variables and Secrets**, add:
   - `TOKEN` (secret): a long random string. The connector URL becomes `https://<your-worker>.workers.dev/mcp/<TOKEN>`.
   - or `TOKEN_SHA256` instead: the SHA-256 (hex) of that string, so the token itself is stored nowhere. One of the two is required.
   - `HOME_STATION` (optional): a station name, e.g. `Mons`.
   - `COVERED_AGENCIES` (optional): the companies your pass covers, comma separated. The default is `NMBS/SNCB`; another example is `NMBS/SNCB,STIB`.
   - `CONTACT` (optional): a contact URL or email for the User-Agent. The default is this repository's URL.
3. Add the URL as a custom connector in your MCP client.

The server speaks MCP over Streamable HTTP with plain JSON responses (no SSE). It is stateless.

## Data and fair use

- Train data: [iRail](https://irail.be) (SNCB/NMBS open data). Results are cached briefly, and vehicle lookups run three at a time at most.
- Routes: [Transitous](https://transitous.org), which runs the [MOTIS](https://github.com/motis-project/motis) engine on open timetables. See the [Transitous data sources](https://transitous.org/sources/) and their [usage policy](https://transitous.org/api/). This connector makes a few requests a day for one person.
- Walking routes and addresses: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.

Every request carries a User-Agent that names this project and links back here.

## License

MIT, see [LICENSE](LICENSE).

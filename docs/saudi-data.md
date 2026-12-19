# Saudi lookup data

The Worker resolves explicit Saudi inputs against 13 regions, 24 populated places and the country record (102358). English spellings follow TenderScore's region and city labels. Alternate names are curated, including Arabic. A conflicting region or unknown city falls through to search. Bare names still use the global country-only input contract.

Points, IDs and administrative codes are adapted from [GeoNames SA.zip](https://download.geonames.org/export/dump/SA.zip), 2026-12-19, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). To update, match geonameid to id, verify feature code and admin1 code, then copy latitude and longitude. Keep GeoNames codes as strings with leading zeros. They differ from Etimad IDs.

Region bounding boxes are approximate, derived separately from [geoBoundaries gbOpen SAU ADM1](https://www.geoboundaries.org/api/current/gbOpen/SAU/ADM1/), SAU-ADM1-25081817, © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), Wambacher, [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Each box uses the longitude and latitude extremes rounded outward to 0.01 degrees. Use them for screening only. Preserve source attribution when displaying this data.

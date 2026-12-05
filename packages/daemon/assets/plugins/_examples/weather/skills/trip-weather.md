---
name: trip-weather
description: Use when the user is planning a trip or asks what to pack or wear somewhere.
---

1. Work out the destination and the travel dates. If the user didn't say, check their calendar for a trip in the next two weeks; if there's still no date, ask.
2. Call `plugin_weather__get_forecast` for the destination, with enough days to cover the trip (at most 7). If the trip is more than a week away, say the forecast isn't available yet and give typical weather for that month instead.
3. Write a short packing list based on the forecast: clothes for the highs and lows, rain gear if any day is 40% or more, and anything the user's calendar events need (a suit for a wedding, gear for a hike).
4. Keep it to one short paragraph about the weather, then the list.

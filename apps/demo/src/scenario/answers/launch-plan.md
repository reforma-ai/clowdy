The dashboard asks for all of its numbers in one slow request and shows three headings. I'll split the work:

1. Metrics API with a period and the change against the one before
2. Tiles and charts, each with a loading state
3. Tests, and a check in the browser

The API and the interface don't depend on each other, so they go to **threads of their own** on Codex and Cursor. I stay here and put the results together.

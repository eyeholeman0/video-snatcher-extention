# YouTube Extraction Issues

## Expected Flow
1. User navigates to YouTube video page
2. `webNavigation.onCompleted` fires → `startYoutubeExtractor` calls trigger
3. `trigger` calls `maybeExtract(tabId, frameId, url)`
4. `videoIdFromUrl(url)` extracts video ID
5. `extractVideo()` sends `page:fetchText` to content script
6. Content script fetches InnerTube API response
7. Response parsed and registered as one "progressive" record

## Potential Issues

### Issue 1: Content script timing race
- Content script runs at `document_idle`
- YouTube extraction fires at `webNavigation.onCompleted`
- These might race if extraction fires before content script loads
- Code has 2-attempt retry with 750ms delay, but might not be enough

### Issue 2: Message type validation
- `page:fetchText` payload construction looks correct
- Has `method` and `body` fields as expected
- Content script handler returns `true` to keep reply channel open

### Issue 3: YouTube URL detection
- Changes to `videoIdFromUrl()` look good (fix for trailing slash)
- Patterns cover all major YouTube URL shapes
- But might not trigger if page doesn't match patterns

### Issue 4: Silent failures
- Extraction failures are logged via `logDetection("yt:extract-failed", ...)`
- But user might not be checking the detection log


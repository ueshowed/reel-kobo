// OCR with the Vision framework built into macOS 13+ (Japanese), run by osascript -l JavaScript.
// argv[0]: UTF-8 file with one image path per line, argv[1]: JSON output (same shape as ocr-win.ps1).
// NOTE: written without a Mac at hand; reel-kobo falls back to "no OCR" if this fails.
ObjC.import('Foundation');
ObjC.import('Vision');
function run(argv) {
  const list = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js.split('\n').filter(s => s.length);
  const out = [];
  for (const p of list) {
    const url = $.NSURL.fileURLWithPath(p);
    const req = $.VNRecognizeTextRequest.alloc.init;
    req.recognitionLanguages = $(['ja-JP', 'en-US']);
    req.recognitionLevel = 0;            // accurate
    req.usesLanguageCorrection = false;
    const h = $.VNImageRequestHandler.alloc.initWithURLOptions(url, $({}));
    h.performRequestsError($([req]), null);
    const res = req.results; const lines = [];
    for (let i = 0; i < res.count; i++) {
      const o = res.objectAtIndex(i); const c = o.topCandidates(1).objectAtIndex(0); const bb = o.boundingBox;
      lines.push({ text: c.string.js.replace(/\s/g, ''), x: bb.origin.x, y: 1 - bb.origin.y - bb.size.height, w: bb.size.width, h: bb.size.height });
    }
    out.push({ file: p, lines });
  }
  $.NSString.alloc.initWithUTF8String(JSON.stringify(out)).writeToFileAtomicallyEncodingError(argv[1], true, $.NSUTF8StringEncoding, null);
}

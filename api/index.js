// Vercel serverless entry: every request is routed here (see vercel.json) and handled by server.js.
// Static files in /public (engine, review-core.js) are served by Vercel directly.
module.exports = require('../server.js');

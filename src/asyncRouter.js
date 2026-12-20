// Express 4 ignores rejected promises from async handlers, and Node then stops
// the whole process. This router passes those errors to the error handler in
// server.js, so one failed request stays one failed request.
const express = require('express');

const wrap = (fn) => (req, res, next) => {
  try { Promise.resolve(fn(req, res, next)).catch(next); } catch (e) { next(e); }
};

module.exports = function asyncRouter() {
  const router = express.Router();
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) => original(path, ...handlers.map(wrap));
  }
  return router;
};

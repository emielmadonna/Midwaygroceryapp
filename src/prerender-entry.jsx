import React from 'react';
import { renderToString } from 'react-dom/server';
import { App, freezeClock } from './midway.jsx';

// Render with a fixed clock; the browser hydrates with the same one (see midway.jsx).
export function render(initialBootstrap = null, builtAt = Date.now()) {
  freezeClock(builtAt);
  return renderToString(<App initialBootstrap={initialBootstrap} />);
}

import React from 'react';
import { renderToString } from 'react-dom/server';
import { App } from './midway.jsx';

export function render(initialBootstrap = null) {
  return renderToString(<App initialBootstrap={initialBootstrap} />);
}

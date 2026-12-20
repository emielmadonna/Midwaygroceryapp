import { defineConfig } from 'vite';
import trimPageCss from './scripts/vite-trim-page-css.js';

export default defineConfig({
  plugins: [trimPageCss()],
  build: {
    rollupOptions: {
      input: {
        main: 'index.html',
        admin: 'admin.html',
        manage: 'manage.html',
        rvPark: 'rv-park.html',
        tentCamping: 'tent-camping.html',
        webcam: 'webcam.html',
        lakeWenatchee: 'lake-wenatchee.html',
      },
    },
  },
});

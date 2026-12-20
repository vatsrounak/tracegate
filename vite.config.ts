import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Single Custom UI bundle shared by jira:issuePanel and jira:adminPage.
// Forge requires relative asset URLs (base './') and a directory resource path.
export default defineConfig({
  root: 'src/frontend',
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});

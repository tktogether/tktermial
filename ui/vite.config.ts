import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-xterm', test: /node_modules[\\/]@xterm[\\/]/, priority: 30 },
            { name: 'vendor-lucide', test: /node_modules[\\/]lucide-react[\\/]/, priority: 25 },
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/, priority: 20 },
            { name: 'i18n-zh-cn', test: /src[\\/]i18n[\\/]zh-CN\.json$/, priority: 18 },
            { name: 'vendor-i18n-zod', test: /node_modules[\\/](i18next|react-i18next|zod)[\\/]/, priority: 15 },
            { name: 'feature-sftp', test: /src[\\/]features[\\/]sftp[\\/](?!TransferOverview\.tsx$)/, priority: 12 },
            { name: 'vendor-tauri', test: /node_modules[\\/]@tauri-apps[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
  },
})

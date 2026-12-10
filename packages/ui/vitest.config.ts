import vue from '@vitejs/plugin-vue'
import { defineProject } from 'vitest/config'

export default defineProject({
  plugins: [vue()],
  test: {
    name: 'ui-dom',
    include: ['src/**/*.dom.test.ts'],
    environment: 'happy-dom',
  },
})

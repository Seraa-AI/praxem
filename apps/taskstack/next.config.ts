import type { NextConfig } from 'next'

const config: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@ai-runtime/core', '@ai-runtime/react'],
}

export default config

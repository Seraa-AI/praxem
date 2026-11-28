import { defineConfig, defineDocs } from 'fumadocs-mdx/config'

export const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
})

export default defineConfig({
  mdxOptions: {
    // Low-saturation token colours, so code reads against the site's graphite
    // palette instead of competing with it.
    rehypeCodeOptions: {
      themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
    },
  },
})

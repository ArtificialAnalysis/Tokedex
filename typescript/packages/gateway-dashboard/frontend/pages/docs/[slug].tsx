import type { GetStaticPaths, GetStaticProps } from 'next';
import { Documentation } from '../../components/documentation.js';
import { DOCUMENTATION_MANIFEST, type DocumentationArticle } from '../../../src/documentation.js';

export default Documentation;

export const getStaticPaths: GetStaticPaths = async () => ({
  paths: DOCUMENTATION_MANIFEST.map(({ slug }) => ({ params: { slug } })),
  fallback: false,
});

export const getStaticProps: GetStaticProps = async ({ params }) => {
  const { default: data } = await import('../../generated/documentation.json');
  const articles = data as DocumentationArticle[];
  const article = articles.find((entry) => entry.slug === params?.slug);
  if (!article) return { notFound: true };
  const { html: _html, ...readingArticle } = article;
  return { props: { article: readingArticle } };
};

import noRequestContextFetch from './no-request-context-fetch.js';
import requirePublicJsdoc from './require-public-jsdoc.js';

export default {
  meta: {
    name: 'tokedex',
  },
  rules: {
    'no-request-context-fetch': noRequestContextFetch,
    'require-public-jsdoc': requirePublicJsdoc,
  },
};

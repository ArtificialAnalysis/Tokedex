import fetchDeclaresRedirect from './fetch-declares-redirect.js';
import noRequestContextFetch from './no-request-context-fetch.js';
import noTaskCitation from './no-task-citation.js';
import requirePublicJsdoc from './require-public-jsdoc.js';
import steadyBrowserTests from './steady-browser-tests.js';

export default {
  meta: {
    name: 'tokedex',
  },
  rules: {
    'fetch-declares-redirect': fetchDeclaresRedirect,
    'no-request-context-fetch': noRequestContextFetch,
    'no-task-citation': noTaskCitation,
    'require-public-jsdoc': requirePublicJsdoc,
    'steady-browser-tests': steadyBrowserTests,
  },
};

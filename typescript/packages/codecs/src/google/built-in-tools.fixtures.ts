// Gemini responses to built-in tools, recorded from Google's v1beta GenerateContent
// on 2026-11-23. Model ids, response ids, thought signatures, search-chip HTML and
// redirect URLs are replaced; every field name, nesting and count is as recorded.

/** Code execution: the code, its result and the answer, each in its own Part. */
export const GEMINI_CODE_EXECUTION_RESPONSE = {
  "candidates": [
    {
      "content": {
        "parts": [
          {
            "executableCode": {
              "language": "PYTHON",
              "code": "def sum_first_n_primes(n):\n    primes = []\n    num = 2\n    while len(primes) < n:\n        is_prime = True\n        for p in primes:\n            if p * p > num:\n                break\n            if num % p == 0:\n                is_prime = False\n                break\n        if is_prime:\n            primes.append(num)\n        num += 1\n    return sum(primes)\n\nresult = sum_first_n_primes(50)\nprint(result)\n",
              "id": "call_3615656628027694681"
            },
            "thoughtSignature": "c2lnbmF0dXJl01"
          },
          {
            "codeExecutionResult": {
              "outcome": "OUTCOME_OK",
              "output": "5117\n",
              "id": "call_3615656628027694681"
            }
          },
          {
            "text": "The sum of the first 50 prime numbers is **5117**.",
            "thoughtSignature": "c2lnbmF0dXJl02"
          }
        ],
        "role": "model"
      },
      "finishReason": "STOP",
      "index": 0
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 22,
    "candidatesTokenCount": 156,
    "totalTokenCount": 342,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 22
      }
    ],
    "toolUsePromptTokenCount": 164,
    "toolUsePromptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 164
      }
    ],
    "serviceTier": "standard"
  },
  "modelVersion": "fixture-gemini-tools",
  "responseId": "fixture-jC0Ea5ua"
} as const;

/** The same, streamed: the result's frame reports prompt tokens only, with no candidate index. */
export const GEMINI_CODE_EXECUTION_STREAM = [
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "executableCode": {
                "language": "PYTHON",
                "code": "def sum_first_n_primes(n):\n    primes = []\n    num = 2\n    while len(primes) < n:\n        is_prime = True\n        for p in primes:\n            if p * p > num:\n                break\n            if num % p == 0:\n                is_prime = False\n                break\n        if is_prime:\n            primes.append(num)\n        num += 1\n    return sum(primes)\n\nresult = sum_first_n_primes(50)\nprint(result)\n",
                "id": "call_7500013925935979599"
              },
              "thoughtSignature": "c2lnbmF0dXJl03"
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 22,
      "candidatesTokenCount": 139,
      "totalTokenCount": 161,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 22
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-jS0Ea4Wn"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "codeExecutionResult": {
                "outcome": "OUTCOME_OK",
                "output": "5117\n",
                "id": "call_7500013925935979599"
              }
            }
          ],
          "role": "model"
        }
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 22,
      "totalTokenCount": 22,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 22
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-jS0Ea4Wn"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "The sum"
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 22,
      "candidatesTokenCount": 2,
      "totalTokenCount": 24,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 22
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-jS0Ea4Wn"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": " of the first 50 prime numbers is **5117**."
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 22,
      "candidatesTokenCount": 17,
      "totalTokenCount": 39,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 22
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-jS0Ea4Wn"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "",
              "thoughtSignature": "c2lnbmF0dXJl04"
            }
          ],
          "role": "model"
        },
        "finishReason": "STOP",
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 22,
      "candidatesTokenCount": 156,
      "totalTokenCount": 342,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 22
        }
      ],
      "toolUsePromptTokenCount": 164,
      "toolUsePromptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 164
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-jS0Ea4Wn"
  }
] as const;

/** Google Search grounding: the queries it ran are listed in groundingMetadata. */
export const GEMINI_SEARCH_RESPONSE = {
  "candidates": [
    {
      "content": {
        "parts": [
          {
            "text": "Kimi Antonelli won the most recent Formula 1 Drivers' Championship for the 2026 season.",
            "thoughtSignature": "c2lnbmF0dXJl05"
          }
        ],
        "role": "model"
      },
      "finishReason": "STOP",
      "index": 0,
      "groundingMetadata": {
        "searchEntryPoint": {
          "renderedContent": "<div class=\"container\">search chips</div>"
        },
        "groundingChunks": [
          {
            "web": {
              "uri": "https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture",
              "title": "wikipedia.org"
            }
          }
        ],
        "groundingSupports": [
          {
            "segment": {
              "endIndex": 86,
              "text": "Kimi Antonelli won the most recent Formula 1 Drivers' Championship for the 2026 season"
            },
            "groundingChunkIndices": [
              0
            ]
          }
        ],
        "webSearchQueries": [
          "who won the most recent formula 1 drivers championship"
        ]
      }
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 15,
    "candidatesTokenCount": 29,
    "totalTokenCount": 44,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 15
      }
    ],
    "serviceTier": "standard"
  },
  "modelVersion": "fixture-gemini-tools",
  "responseId": "fixture-hi0Ea4uF"
} as const;

/** The same, streamed: grounding arrives with the finish reason. */
export const GEMINI_SEARCH_STREAM = [
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "Andrea K"
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 15,
      "candidatesTokenCount": 2,
      "totalTokenCount": 17,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 15
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-iC0Ea8yc"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "imi Antonelli won the most recent Formula One World Drivers' Championship"
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 15,
      "candidatesTokenCount": 18,
      "totalTokenCount": 33,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 15
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-iC0Ea8yc"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "."
            }
          ],
          "role": "model"
        },
        "index": 0
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 15,
      "candidatesTokenCount": 18,
      "totalTokenCount": 33,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 15
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-iC0Ea8yc"
  },
  {
    "candidates": [
      {
        "content": {
          "parts": [
            {
              "text": "",
              "thoughtSignature": "c2lnbmF0dXJl06"
            }
          ],
          "role": "model"
        },
        "finishReason": "STOP",
        "index": 0,
        "groundingMetadata": {
          "searchEntryPoint": {
            "renderedContent": "<div class=\"container\">search chips</div>"
          },
          "groundingChunks": [
            {
              "web": {
                "uri": "https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture",
                "title": "wikipedia.org"
              }
            }
          ],
          "groundingSupports": [
            {
              "segment": {
                "endIndex": 81,
                "text": "Andrea Kimi Antonelli won the most recent Formula One World Drivers' Championship"
              },
              "groundingChunkIndices": [
                0
              ]
            }
          ],
          "webSearchQueries": [
            "formula 1 drivers champion 2025 2026"
          ]
        }
      }
    ],
    "usageMetadata": {
      "promptTokenCount": 15,
      "candidatesTokenCount": 22,
      "totalTokenCount": 37,
      "promptTokensDetails": [
        {
          "modality": "TEXT",
          "tokenCount": 15
        }
      ],
      "serviceTier": "standard"
    },
    "modelVersion": "fixture-gemini-tools",
    "responseId": "fixture-iC0Ea8yc"
  }
] as const;

/** Google Maps grounding: its query is listed in webSearchQueries too. */
export const GEMINI_MAPS_RESPONSE = {
  "candidates": [
    {
      "content": {
        "parts": [
          {
            "text": "Heyma Yemeni Coffee & Brunch is a highly rated coffee shop located within walking distance.",
            "thoughtSignature": "c2lnbmF0dXJl07"
          }
        ],
        "role": "model"
      },
      "finishReason": "STOP",
      "index": 0,
      "groundingMetadata": {
        "groundingChunks": [
          {
            "maps": {
              "uri": "https://maps.google.com/maps?cid=8284162131683439505",
              "title": "Heyma Yemeni Coffee & Brunch - Google Maps",
              "text": "**Title:** Fixture Coffee",
              "placeId": "ChIJ9-7JeueBhYARkfO7QJFB93I"
            }
          }
        ],
        "groundingSupports": [
          {
            "segment": {
              "endIndex": 90,
              "text": "Heyma Yemeni Coffee & Brunch is a highly rated coffee shop located within walking distance"
            },
            "groundingChunkIndices": [
              0
            ]
          }
        ],
        "webSearchQueries": [
          "coffee shops near me"
        ]
      }
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 15,
    "candidatesTokenCount": 22,
    "totalTokenCount": 37,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 15
      }
    ],
    "serviceTier": "standard"
  },
  "modelVersion": "fixture-gemini-tools",
  "responseId": "fixture-ji0Ea5Te"
} as const;

/** URL context: the fetch is reported in urlContextMetadata and billed as tool-use prompt tokens. */
export const GEMINI_URL_CONTEXT_RESPONSE = {
  "candidates": [
    {
      "content": {
        "parts": [
          {
            "text": "https://example.com serves as a placeholder domain for use in documentation, providing a simple informational page stating that the domain is reserved for illustrative examples and does not require prior coordination to use.",
            "thoughtSignature": "c2lnbmF0dXJl11"
          }
        ],
        "role": "model"
      },
      "finishReason": "STOP",
      "index": 0,
      "urlContextMetadata": {
        "urlMetadata": [
          {
            "retrievedUrl": "https://example.com",
            "urlRetrievalStatus": "URL_RETRIEVAL_STATUS_ERROR"
          }
        ]
      }
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 14,
    "candidatesTokenCount": 54,
    "totalTokenCount": 200,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 14
      }
    ],
    "toolUsePromptTokenCount": 132,
    "toolUsePromptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 132
      }
    ],
    "serviceTier": "standard"
  },
  "modelVersion": "fixture-gemini-tools",
  "responseId": "fixture-iS0Ea8ef"
} as const;

/** Search beside a function, with includeServerSideToolInvocations: each search is a toolCall Part and its toolResponse. */
export const GEMINI_SERVER_SIDE_INVOCATIONS_RESPONSE = {
  "candidates": [
    {
      "content": {
        "parts": [
          {
            "functionCall": {
              "name": "lookup_weather",
              "args": {
                "city": "Paris"
              },
              "id": "call_15693592864863535628"
            },
            "thoughtSignature": "c2lnbmF0dXJl08"
          },
          {
            "thoughtSignature": "c2lnbmF0dXJl09",
            "toolCall": {
              "toolType": "GOOGLE_SEARCH_WEB",
              "args": {
                "queries": [
                  "Paris news headline current",
                  "Paris latest news headline 2026"
                ]
              },
              "id": "call_15693592864863535321"
            }
          },
          {
            "thoughtSignature": "c2lnbmF0dXJl10",
            "toolResponse": {
              "toolType": "GOOGLE_SEARCH_WEB",
              "response": {
                "search_suggestions": "<div class=\"container\">search chips</div>"
              },
              "id": "call_15693592864863535321"
            }
          }
        ],
        "role": "model"
      },
      "finishReason": "STOP"
    }
  ],
  "usageMetadata": {
    "promptTokenCount": 64,
    "candidatesTokenCount": 43,
    "totalTokenCount": 107,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 64
      }
    ],
    "serviceTier": "standard"
  },
  "modelVersion": "fixture-gemini-tools",
  "responseId": "fixture-NC4Ea5Cz"
} as const;


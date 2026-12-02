// xAI's own Responses stream for grok-4.6, recorded on 2026-10-15 without
// `include`: a reasoning summary with no encrypted content, then the answer.
export const XAI_RECORDED_STREAM_WITHOUT_INCLUDE: readonly Record<string, unknown>[] = [
  {
    "sequence_number": 0,
    "type": "response.created",
    "response": {
      "created_at": 1792038185,
      "completed_at": null,
      "id": "ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "max_output_tokens": null,
      "model": "grok-4.6",
      "object": "response",
      "output": [],
      "parallel_tool_calls": true,
      "previous_response_id": null,
      "reasoning": {
        "effort": "low",
        "summary": "detailed"
      },
      "temperature": 0.699999988079071,
      "text": {
        "format": {
          "type": "text"
        }
      },
      "tool_choice": "auto",
      "tools": [],
      "top_p": 0.949999988079071,
      "usage": null,
      "user": null,
      "incomplete_details": null,
      "status": "in_progress",
      "store": false,
      "metadata": {
        "system_fingerprint": "fp_e41c6060b2628547"
      },
      "background": false,
      "service_tier": "default",
      "truncation": "disabled",
      "top_logprobs": 0,
      "presence_penalty": 0,
      "frequency_penalty": 0,
      "prompt_cache_key": null,
      "max_tool_calls": null,
      "safety_identifier": null,
      "error": null,
      "instructions": null
    }
  },
  {
    "sequence_number": 1,
    "type": "response.in_progress",
    "response": {
      "created_at": 1792038185,
      "completed_at": null,
      "id": "ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "max_output_tokens": null,
      "model": "grok-4.6",
      "object": "response",
      "output": [],
      "parallel_tool_calls": true,
      "previous_response_id": null,
      "reasoning": {
        "effort": "low",
        "summary": "detailed"
      },
      "temperature": 0.699999988079071,
      "text": {
        "format": {
          "type": "text"
        }
      },
      "tool_choice": "auto",
      "tools": [],
      "top_p": 0.949999988079071,
      "usage": null,
      "user": null,
      "incomplete_details": null,
      "status": "in_progress",
      "store": false,
      "metadata": {
        "system_fingerprint": "fp_e41c6060b2628547"
      },
      "background": false,
      "service_tier": "default",
      "truncation": "disabled",
      "top_logprobs": 0,
      "presence_penalty": 0,
      "frequency_penalty": 0,
      "prompt_cache_key": null,
      "max_tool_calls": null,
      "safety_identifier": null,
      "error": null,
      "instructions": null
    }
  },
  {
    "sequence_number": 2,
    "type": "response.output_item.added",
    "item": {
      "id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "summary": [],
      "type": "reasoning",
      "status": "in_progress"
    },
    "output_index": 0
  },
  {
    "sequence_number": 3,
    "type": "response.reasoning_summary_part.added",
    "item_id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 0,
    "part": {
      "text": "",
      "type": "summary_text"
    },
    "summary_index": 0
  },
  {
    "sequence_number": 4,
    "type": "response.reasoning_summary_text.delta",
    "delta": "The user requested a",
    "item_id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 0,
    "summary_index": 0
  },
  {
    "sequence_number": 5,
    "type": "response.reasoning_summary_text.delta",
    "delta": " simple confirmation.",
    "item_id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 0,
    "summary_index": 0
  },
  {
    "sequence_number": 6,
    "type": "response.reasoning_summary_text.done",
    "item_id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 0,
    "summary_index": 0,
    "text": "The user requested a simple confirmation."
  },
  {
    "sequence_number": 7,
    "type": "response.reasoning_summary_part.done",
    "item_id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 0,
    "part": {
      "text": "The user requested a simple confirmation.",
      "type": "summary_text"
    },
    "summary_index": 0
  },
  {
    "sequence_number": 8,
    "type": "response.output_item.done",
    "item": {
      "id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "summary": [
        {
          "text": "The user requested a simple confirmation.",
          "type": "summary_text"
        }
      ],
      "type": "reasoning",
      "status": "completed"
    },
    "output_index": 0
  },
  {
    "sequence_number": 9,
    "type": "response.output_item.added",
    "item": {
      "content": [],
      "id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "role": "assistant",
      "type": "message",
      "status": "in_progress"
    },
    "output_index": 1
  },
  {
    "sequence_number": 10,
    "type": "response.content_part.added",
    "content_index": 0,
    "item_id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 1,
    "part": {
      "type": "output_text",
      "text": "",
      "logprobs": [],
      "annotations": []
    }
  },
  {
    "sequence_number": 11,
    "type": "response.output_text.delta",
    "content_index": 0,
    "delta": "OK",
    "item_id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 1,
    "logprobs": []
  },
  {
    "sequence_number": 12,
    "type": "response.output_text.done",
    "content_index": 0,
    "item_id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 1,
    "text": "OK",
    "logprobs": []
  },
  {
    "sequence_number": 13,
    "type": "response.content_part.done",
    "content_index": 0,
    "item_id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
    "output_index": 1,
    "part": {
      "type": "output_text",
      "text": "OK",
      "logprobs": [],
      "annotations": []
    }
  },
  {
    "sequence_number": 14,
    "type": "response.output_item.done",
    "item": {
      "content": [
        {
          "type": "output_text",
          "text": "OK",
          "logprobs": [],
          "annotations": []
        }
      ],
      "id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "role": "assistant",
      "type": "message",
      "status": "completed"
    },
    "output_index": 1
  },
  {
    "sequence_number": 15,
    "type": "response.completed",
    "response": {
      "created_at": 1792038185,
      "completed_at": 1792038187,
      "id": "ff6cde9e-2017-9522-826d-e7123a9e0f9e",
      "max_output_tokens": null,
      "model": "grok-4.6",
      "object": "response",
      "output": [
        {
          "id": "rs_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
          "summary": [
            {
              "text": "The user requested a simple confirmation.",
              "type": "summary_text"
            }
          ],
          "type": "reasoning",
          "status": "completed"
        },
        {
          "content": [
            {
              "type": "output_text",
              "text": "OK",
              "logprobs": [],
              "annotations": []
            }
          ],
          "id": "msg_ff6cde9e-2017-9522-826d-e7123a9e0f9e",
          "role": "assistant",
          "type": "message",
          "status": "completed"
        }
      ],
      "parallel_tool_calls": true,
      "previous_response_id": null,
      "reasoning": {
        "effort": "low",
        "summary": "detailed"
      },
      "temperature": 0.699999988079071,
      "text": {
        "format": {
          "type": "text"
        }
      },
      "tool_choice": "auto",
      "tools": [],
      "top_p": 0.949999988079071,
      "usage": {
        "input_tokens": 639,
        "input_tokens_details": {
          "cached_tokens": 512
        },
        "output_tokens": 102,
        "output_tokens_details": {
          "reasoning_tokens": 101
        },
        "total_tokens": 741,
        "num_sources_used": 0,
        "num_server_side_tools_used": 0,
        "cost_in_usd_ticks": 11220000,
        "context_details": {
          "input_tokens": 639,
          "output_tokens": 109
        }
      },
      "user": null,
      "incomplete_details": null,
      "status": "completed",
      "store": false,
      "metadata": {
        "system_fingerprint": "fp_e41c6060b2628547"
      },
      "background": false,
      "service_tier": "default",
      "truncation": "disabled",
      "top_logprobs": 0,
      "presence_penalty": 0,
      "frequency_penalty": 0,
      "prompt_cache_key": null,
      "max_tool_calls": null,
      "safety_identifier": null,
      "error": null,
      "instructions": null
    }
  }
];

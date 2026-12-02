# @tokedex/bedrock

Amazon Bedrock's Converse API (`POST /model/{modelId}/converse` and `/converse-stream` on
`bedrock-runtime.{region}.amazonaws.com`) as a Tokedex provider.

The client is built by a compiled deployment: the composition root supplies the reviewed origin and
an AWS SigV4 signer for service `bedrock`, so the client never reads an AWS credential itself. The
wire translation lives in `@tokedex/codecs/bedrock-converse`.

# Pronto — domain glossary

Terms used in code, issues and reviews. Use these words; avoid the synonyms listed.

## Conversation turn

One customer message and everything Pronto decides in response: the next
conversation state, the replies, and any side effects (save the customer's
name, submit a booking). Decided by `decideTurn()` in
`src/lib/customer/turn.ts`, which holds all customer-flow rules and never
touches Supabase or Twilio. The **shell** (`handleCustomerMessage()` in
`src/lib/customer/handler.ts`) loads what the turn needs and carries out what
it returns.

_Avoid:_ "handler logic", "NLU step" (extraction is only one part of a turn).

## Stage

Where a conversation is in the booking flow (`ConversationStage`, e.g.
`awaiting_pickup`). Moves only through `ALLOWED_TRANSITIONS` in
`src/lib/customer/stateMachine.ts`. A turn that would make an illegal move
keeps the conversation as it is and asks the current question again.

## Extraction

Claude reading one message and returning the booking fields it contains
(`FieldDelta`). Claude is a parser, not an agent: it never chooses the stage
or the reply.

## Resolvers

The lookups a conversation turn may need partway through: extraction,
geocoding, reverse geocoding, routing. Passed into `decideTurn()`; production
uses Claude and Google Maps, tests use fakes.

## Landmark

An ambiguous place (Pearson, Union Station, Billy Bishop) that needs a
sub-location — a terminal or entrance — before it can be priced. While the
customer chooses, the conversation is at the `awaiting_landmark` stage with a
`pendingLandmark`.

## Quote

The fare shown in the confirmation summary, as a ±5% range with HST included.
Computed by the pure fare calculator from route distance and duration, in
Toronto time.

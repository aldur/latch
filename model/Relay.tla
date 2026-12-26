----------------------------- MODULE Relay -----------------------------
EXTENDS Naturals, FiniteSets, Sequences

CONSTANT Limit
VARIABLES connected, issued, current, pending, cancelled, replies
vars == <<connected, issued, current, pending, cancelled, replies>>

Init ==
    /\ connected = FALSE
    /\ issued = 0
    /\ current = 0
    /\ pending = {}
    /\ cancelled = {}
    /\ replies = <<>>

Connect ==
    /\ ~connected
    /\ connected' = TRUE
    /\ UNCHANGED <<issued, current, pending, cancelled, replies>>

Request ==
    /\ connected /\ current = 0 /\ issued < Limit
    /\ issued' = issued + 1
    /\ current' = issued + 1
    /\ pending' = pending \cup {issued + 1}
    /\ UNCHANGED <<connected, cancelled, replies>>

\* Disconnect and overlapping requests both clear the active operation.
Disconnect ==
    /\ connected
    /\ connected' = FALSE
    /\ cancelled' = cancelled \cup ({current} \ {0})
    /\ current' = 0
    /\ UNCHANGED <<issued, pending, replies>>

\* The relay can finish after the port has closed.
Finish(id) ==
    /\ id \in pending
    /\ pending' = pending \ {id}
    /\ IF current = id
          THEN /\ replies' = Append(replies, id)
               /\ current' = 0
          ELSE UNCHANGED <<replies, current>>
    /\ UNCHANGED <<connected, issued, cancelled>>

Next == Connect \/ Request \/ Disconnect \/ (\E id \in pending : Finish(id))
Spec == Init /\ [][Next]_vars /\ (\A id \in 1..Limit : WF_vars(Finish(id)))

Delivered == {replies[i] : i \in 1..Len(replies)}
NoCancelledReply == Delivered \cap cancelled = {}
AtMostOnce == Cardinality(Delivered) = Len(replies)
PortOwnsRequest == current # 0 => connected /\ current \in pending
Resolved == \A id \in 1..Limit : (current = id) ~> (id \in Delivered \cup cancelled)
========================================================================

from nini_protocol import PROTOCOL_VERSION, Event, Message, Session


def test_protocol_version() -> None:
    assert PROTOCOL_VERSION == 1


def test_event_round_trip() -> None:
    event = Event(id="evt_1", session_id="ses_1", seq=1, type="session.created")
    restored = Event.model_validate_json(event.model_dump_json())
    assert restored == event
    assert restored.seq == 1


def test_message_and_session_defaults() -> None:
    message = Message(id="msg_1", session_id="ses_1", role="user", content="hi")
    session = Session(id="ses_1")
    assert message.role == "user"
    assert session.status == "idle"

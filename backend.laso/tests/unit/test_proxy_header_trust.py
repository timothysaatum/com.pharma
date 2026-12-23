from types import SimpleNamespace

from app.core import deps


def _request(client_host: str, forwarded_for: str | None = None):
    headers = {}
    if forwarded_for is not None:
        headers["X-Forwarded-For"] = forwarded_for
    return SimpleNamespace(
        client=SimpleNamespace(host=client_host),
        headers=headers,
    )


def test_forwarded_header_is_ignored_from_untrusted_client(monkeypatch):
    monkeypatch.setattr(deps.settings, "TRUST_PROXY_HEADERS", True)
    monkeypatch.setattr(deps.settings, "TRUSTED_PROXY_IPS", ["10.0.0.0/8"])

    ip = deps.get_client_ip(_request("203.0.113.10", "198.51.100.99"))

    assert ip == "203.0.113.10"


def test_forwarded_header_is_used_from_trusted_proxy(monkeypatch):
    monkeypatch.setattr(deps.settings, "TRUST_PROXY_HEADERS", True)
    monkeypatch.setattr(deps.settings, "TRUSTED_PROXY_IPS", ["10.0.0.0/8"])

    ip = deps.get_client_ip(_request("10.1.2.3", "198.51.100.99, 10.1.2.3"))

    assert ip == "198.51.100.99"


def test_forwarded_header_ignores_attacker_prepended_addresses(monkeypatch):
    monkeypatch.setattr(deps.settings, "TRUST_PROXY_HEADERS", True)
    monkeypatch.setattr(deps.settings, "TRUSTED_PROXY_IPS", ["10.0.0.0/8"])

    ip = deps.get_client_ip(
        _request("10.1.2.3", "198.51.100.99, 203.0.113.7")
    )

    assert ip == "203.0.113.7"


def test_forwarded_header_is_ignored_when_proxy_trust_is_disabled(monkeypatch):
    monkeypatch.setattr(deps.settings, "TRUST_PROXY_HEADERS", False)
    monkeypatch.setattr(deps.settings, "TRUSTED_PROXY_IPS", ["10.0.0.0/8"])

    ip = deps.get_client_ip(_request("10.1.2.3", "198.51.100.99"))

    assert ip == "10.1.2.3"

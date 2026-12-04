"""Issue/renew the download certificate with ACME DNS-01 and deploy to CDN."""
import datetime
import json
import os
from pathlib import Path
import tempfile
import time
import urllib.parse

from acme import challenges, client, messages
import josepy
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from cloud import credentials, request, rpc

DOMAIN = "downloads.zioon.tech"
ZONE = "zioon.tech"
DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory"


def dns(action, parameters, auth):
    return rpc("alidns.aliyuncs.com", "2015-01-09", action, parameters, auth)


def propagated(name, value):
    # Public recursive resolution must see the exact TXT before validation.
    url = "https://dns.google/resolve?" + urllib.parse.urlencode({"name": name, "type": "TXT"})
    body, _, _ = request(url, timeout=15)
    result = json.loads(body)
    return any(answer.get("type") == 16 and answer.get("data", "").strip('"') == value
               for answer in result.get("Answer", []))


def main():
    auth = credentials()
    now = datetime.datetime.now(datetime.timezone.utc)
    state = rpc("cdn.aliyuncs.com", "2018-05-10", "DescribeDomainCertificateInfo",
                {"DomainName": DOMAIN}, auth)
    entries = state.get("CertInfos", {}).get("CertInfo", [])
    for entry in entries:
        expiry = entry.get("CertExpireTime")
        if entry.get("ServerCertificateStatus") == "on" and expiry:
            expires = datetime.datetime.fromisoformat(expiry.replace("Z", "+00:00"))
            if expires - now > datetime.timedelta(days=30):
                print(json.dumps({"certificate": "valid", "expires": expiry}))
                return
    account_key = josepy.JWKRSA(key=rsa.generate_private_key(public_exponent=65537, key_size=2048))
    net = client.ClientNetwork(account_key, user_agent="ADC-CDN-Certificate/1")
    acme = client.ClientV2(client.ClientV2.get_directory(DIRECTORY, net), net)
    acme.new_account(messages.NewRegistration.from_data(terms_of_service_agreed=True))
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    csr = (x509.CertificateSigningRequestBuilder()
           .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, DOMAIN)]))
           .add_extension(x509.SubjectAlternativeName([x509.DNSName(DOMAIN)]), critical=False)
           .sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM))
    order = acme.new_order(csr)
    records = []
    try:
        for authorization in order.authorizations:
            if authorization.body.status == messages.STATUS_VALID:
                continue
            challenge = next(c for c in authorization.body.challenges
                             if isinstance(c.chall, challenges.DNS01))
            value = challenge.chall.validation(account_key)
            rr = "_acme-challenge.downloads"
            record = dns("AddDomainRecord", {
                "DomainName": ZONE, "RR": rr, "Type": "TXT", "Value": value, "TTL": 600}, auth)
            records.append(record["RecordId"])
            print(json.dumps({"dnsChallengeCreated": True}), flush=True)
            deadline = time.monotonic() + 240
            while not propagated(rr + "." + ZONE, value):
                if time.monotonic() >= deadline:
                    raise RuntimeError("ACME TXT propagation deadline exceeded")
                time.sleep(5)
            acme.answer_challenge(challenge, challenge.response(account_key))
        order = acme.poll_and_finalize(order, deadline=datetime.datetime.now() +
                                       datetime.timedelta(seconds=180))
        cert = x509.load_pem_x509_certificate(order.fullchain_pem.encode())
        if DOMAIN not in cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName):
            raise RuntimeError("Issued certificate has the wrong domain")
        pem_key = key.private_bytes(serialization.Encoding.PEM,
                                    serialization.PrivateFormat.TraditionalOpenSSL,
                                    serialization.NoEncryption()).decode()
        # Only a private temporary directory contains a key; never a repository or log.
        with tempfile.TemporaryDirectory(prefix="adc-cdn-certificate-") as tmp:
            private = Path(tmp) / "key.pem"
            fd = os.open(private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as stream:
                stream.write(pem_key)
            result = rpc("cdn.aliyuncs.com", "2018-05-10", "SetCdnDomainSSLCertificate", {
                "DomainName": DOMAIN, "CertType": "upload", "SSLProtocol": "on",
                "CertName": "adc-downloads-" + now.strftime("%Y%m%d-%H%M%S"),
                "SSLPub": order.fullchain_pem, "SSLPri": pem_key}, auth)
        print(json.dumps({"certificateDeployed": True, "requestId": result["RequestId"],
                          "expires": cert.not_valid_after_utc.isoformat()}), flush=True)
    finally:
        for record in records:
            dns("DeleteDomainRecord", {"RecordId": record}, auth)


if __name__ == "__main__":
    main()

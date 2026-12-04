"""Alibaba RPC and OSS transport; credentials and signed requests stay private."""
import base64
import datetime
import email.utils
import hashlib
import hmac
import json
import os
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET


class CloudError(RuntimeError):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(f"Cloud HTTP {status}: {code}")


def request(url, method="GET", data=None, headers=None, timeout=120):
    try:
        with urllib.request.urlopen(urllib.request.Request(
                url, method=method, data=data, headers=headers or {}), timeout=timeout) as response:
            return response.read(), dict(response.headers), response.status
    except urllib.error.HTTPError as error:
        body = error.read()
        try:
            code = json.loads(body).get("Code", "unknown")
        except Exception:
            try:
                code = ET.fromstring(body).findtext("Code") or "unknown"
            except Exception:
                code = "unknown"
        raise CloudError(error.code, code) from None


def rpc(endpoint, version, action, parameters, credentials):
    quote = lambda value: urllib.parse.quote(str(value), safe="~")
    query = dict(parameters, Action=action, Version=version, Format="JSON",
                 SignatureNonce=str(uuid.uuid4()),
                 Timestamp=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    if credentials:
        query.update(AccessKeyId=credentials["AccessKeyId"], SignatureMethod="HMAC-SHA1",
                     SignatureVersion="1.0")
        if credentials.get("SecurityToken"):
            query["SecurityToken"] = credentials["SecurityToken"]
        canonical = "&".join(quote(k) + "=" + quote(query[k]) for k in sorted(query))
        query["Signature"] = base64.b64encode(hmac.new(
            (credentials["AccessKeySecret"] + "&").encode(),
            ("POST&%2F&" + quote(canonical)).encode(), hashlib.sha1).digest()).decode()
    body, _, _ = request("https://" + endpoint + "/", "POST",
                         urllib.parse.urlencode(query).encode(),
                         {"Content-Type": "application/x-www-form-urlencoded"})
    result = json.loads(body)
    if "Code" in result and result["Code"] not in (200, "200", "Success"):
        raise CloudError(400, str(result["Code"]) + ": " + str(result.get("Message", "")))
    return result


def credentials():
    # An explicit private file supports an authorized one-time bootstrap.
    if os.environ.get("CLOUD_CREDENTIALS_FILE"):
        path = Path(os.environ["CLOUD_CREDENTIALS_FILE"])
        if path.stat().st_mode & 0o077:
            raise RuntimeError("Credential file must have mode 0600")
        return json.loads(path.read_text())
    if os.environ.get("GITHUB_REF") != "refs/heads/main":
        raise RuntimeError("Production OIDC is restricted to main")
    url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"] + "&audience=sts.aliyuncs.com"
    body, _, _ = request(url, headers={
        "Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
    oidc = json.loads(body)["value"]
    return rpc("sts.cn-shanghai.aliyuncs.com", "2015-04-01", "AssumeRoleWithOIDC", {
        "RoleArn": os.environ["DEPLOY_ROLE_ARN"],
        "OIDCProviderArn": os.environ["DEPLOY_OIDC_PROVIDER_ARN"],
        "OIDCToken": oidc, "RoleSessionName": "downloads-" + os.environ["GITHUB_RUN_ID"],
        "DurationSeconds": 3600
    }, {})["Credentials"]


def oss(bucket, key, auth, method="GET", data=None, headers=None, query=None):
    headers = dict(headers or {})
    headers["Date"] = email.utils.formatdate(usegmt=True)
    if data is not None:
        headers["Content-MD5"] = base64.b64encode(hashlib.md5(data).digest()).decode()
    if auth.get("SecurityToken"):
        headers["x-oss-security-token"] = auth["SecurityToken"]
    query = query or {}
    resource = "/" + bucket + "/" + key
    signed = "&".join(k + ("=" + str(v) if v else "") for k, v in sorted(query.items())
                      if k in {"cors", "acl", "bucketInfo", "policy", "lifecycle"})
    if signed:
        resource += "?" + signed
    oss_headers = "".join(k.lower() + ":" + str(v).strip() + "\n"
                          for k, v in sorted(headers.items(), key=lambda item: item[0].lower())
                          if k.lower().startswith("x-oss-"))
    text = (method + "\n" + headers.get("Content-MD5", "") + "\n" +
            headers.get("Content-Type", "") + "\n" + headers["Date"] + "\n" + oss_headers + resource)
    signature = base64.b64encode(hmac.new(auth["AccessKeySecret"].encode(),
                                          text.encode(), hashlib.sha1).digest()).decode()
    headers["Authorization"] = "OSS " + auth["AccessKeyId"] + ":" + signature
    url = "https://" + bucket + ".oss-cn-shanghai.aliyuncs.com/" + urllib.parse.quote(key, safe="/")
    if query:
        url += "?" + urllib.parse.urlencode(query)
    return request(url, method, data, headers, timeout=600 if method == "PUT" else 120)

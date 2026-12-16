"""Real network transport for or_gateway.Gateway (requests). Kept apart so the gateway logic stays testable."""
import requests

CONNECT_TIMEOUT = 10
READ_TIMEOUT = 90


class RequestsHttp:
    def get(self, url, headers):
        r = requests.get(url, headers=headers, timeout=(CONNECT_TIMEOUT, 30))
        r.encoding = "utf-8"
        return r.status_code, r.text

    def post_stream(self, url, headers, json_body):
        r = requests.post(url, headers=headers, json=json_body, stream=True, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT))
        r.encoding = "utf-8"   # event streams carry no charset: without this, requests guesses latin-1 and dashes/accents turn into "â"
        return r.status_code, r.iter_lines(decode_unicode=True)

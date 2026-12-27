# HTTPS in front of the gateway on the live VM (see README "HTTPS with Caddy").

# sslip.io resolves 34-71-57-108.sslip.io to 34.71.57.108, so Let's Encrypt can

# issue a certificate without buying a domain. The plain IP keeps working over HTTP.

34-71-57-108.sslip.io {
reverse_proxy 127.0.0.1:8080
}
http://34.71.57.108 {
reverse_proxy 127.0.0.1:8080
}
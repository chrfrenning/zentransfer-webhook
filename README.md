# zentransfer-cloudflare

Sample project implementing a ZenTransfer webhook.
ZenTransfer sends push notifications when new files are received via FTP/FTPS/SFTP/HTTP.
This project can be run on Cloudflare workers and handle file reception.

It will download the file from ZenTransfer and store it in an R2 bucket.
It will create also serve a gallery page showing all the photos in the bucket.
# PoolNode vNext Preview — 共用 location 规则
# 由 poolnode-preview.conf 里的 HTTP / HTTPS 两个 server 块 include，
# 放在 server { } 内部使用。
#
# 只需修改下面一处：location /files/ 的 alias 指向 preview/data。

charset       utf-8;
server_tokens off;
autoindex     off;

sendfile   on;
tcp_nopush on;

# 页面与 Manifest：不缓存，方便更新后立刻生效
location = / {
    try_files /index.html =404;
    add_header Cache-Control "no-store" always;
}

location = /index.html {
    add_header Cache-Control "no-store" always;
}

location = /manifest.json {
    add_header Cache-Control "no-store" always;
    try_files $uri =404;
}

location = /app.js {
    add_header Cache-Control "no-store" always;
    try_files $uri =404;
}

location = /engine.js {
    add_header Cache-Control "no-store" always;
    try_files $uri =404;
}

location /vendor/ {
    add_header Cache-Control "public, max-age=86400" always;
    try_files $uri =404;
}

# ---------------------------------------------------------------- 下载文件本体
# 由 Nginx 直接读文件、切 Range、回 206，没有任何自定义服务端实现。
location /files/ {
    alias /srv/poolnode/preview/data/;

    # 不列目录
    autoindex off;

    # 不跟随符号链接，避免通过软链读到下载目录以外的文件
    # （仅 Linux / FreeBSD 构建支持；其他平台请删掉这一行）
    disable_symlinks on;

    # 关闭动态压缩：Range 依赖原始字节偏移，压缩会破坏 Content-Length/切片语义
    gzip  off;
    gzip_static off;

    # 文件名不可原地覆盖，因此可以长缓存
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    add_header X-Content-Type-Options "nosniff" always;

    default_type application/octet-stream;
}

# ------------------------------------------------------------------- 安全兜底
# 发布脚本默认排除、且不应对外的文件名类别。
# 正则 location 优先级高于前缀 location /files/，所以这些会先被拦下来。
# 注意：这里只覆盖“默认排除类别”；--exclude 自定义项不在其中，见 README。
location ~* ^/files/.*(~|thumbs\.db|desktop\.ini|manifest\.json)$ {
    return 404;
}

# 隐藏文件（.git、.env、.manifest-xxx.json 之类）一律 404，
# 注意这条正则必须在其他 location 之后仍能生效，因此放在文件末尾之前。
location ~ /\. {
    return 404;
}

# 半成品 / 临时文件不对外提供
location ~* \.(part|tmp|crdownload|partial)$ {
    return 404;
}

# 误把整个仓库当作站点根目录时，也不要暴露这些目录
location ~ ^/(scripts|tests|nginx|data)(/|$) {
    return 404;
}

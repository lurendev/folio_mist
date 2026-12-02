# Folio Mist 书籍雾化器
# 构建后数据统一写入 /data（library.json + books/），
# Sealos/K8s 部署时把持久卷挂载到 /data 即可持久化。

FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    FOLIO_DATA_DIR=/data

WORKDIR /app

COPY index.html about.html server.js ./

# 提前创建数据目录，保证首次启动即可写盘
RUN mkdir -p /data

EXPOSE 4173

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||4173)+'/api/library',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]

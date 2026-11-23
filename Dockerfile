FROM node:20
WORKDIR /cyp
COPY spectrum-pcm.js ./
COPY package.json .
RUN npm i
COPY index.js fetcher.js eq.js eq-math.js spectrum.js spectrum-frame.js guard.js fs-safe.js loop-guard.js transfer.js ./
COPY app ./app
EXPOSE 8080
ENTRYPOINT ["node", "."]

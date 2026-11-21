FROM node:20
WORKDIR /cyp
COPY package.json .
RUN npm i
COPY index.js fetcher.js eq.js eq-math.js spectrum.js spectrum-math.js spectrum-frame.js guard.js fs-safe.js loop-guard.js ./
COPY app ./app
EXPOSE 8080
ENTRYPOINT ["node", "."]

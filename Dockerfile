FROM node:20-alpine AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY . .
# Inside a container, listening on localhost only would be unreachable.
ENV TMINUS_HOST=0.0.0.0
EXPOSE 8765
USER node
CMD ["node", "."]

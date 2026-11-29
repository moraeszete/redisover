# RedisOver + Docker + Kubernetes: guia prático

Este exemplo mostra a ideia central do RedisOver (**um Redis para N projetos**) rodando
de verdade: **dois apps** (`auth-app` e `billing-app`) usando **a mesma imagem Docker**
e **o mesmo servidor Redis**, sem colisão de chaves.

O guia tem 3 etapas. Cada uma ensina um conceito novo em cima da anterior:

| Etapa | Ferramenta | O que você aprende |
|---|---|---|
| 1 | `docker build` / `docker run` | Imagem, container, multi-stage build, variáveis de ambiente |
| 2 | `docker compose` | Vários containers juntos, rede interna, volumes, healthcheck |
| 3 | Kubernetes (`kind` ou `minikube`) | Pod, Deployment, StatefulSet, Service, ConfigMap, Secret, probes |

```
                ┌────────────── namespace: redisover-demo ──────────────┐
  port-forward  │  Service auth-app ──► Pod auth-app-xxx  ┐              │
  ────────────► │                   └─► Pod auth-app-yyy  ├─► Service    │
                │  Service billing-app ► Pod billing-…    │    redis ──► redis-0 (StatefulSet + volume)
                │                   └─► Pod billing-…     ┘              │
                └───────────────────────────────────────────────────────┘
   chaves no Redis:  auth-app:user:123   billing-app:user:123
```

## Arquivos

```
examples/k8s-demo/
├── app/server.js          # app HTTP que usa o RedisOver
├── app/package.json
├── Dockerfile             # build multi-stage (biblioteca + app)
├── docker-compose.yml     # etapa 2
└── k8s/                   # etapa 3
    ├── 00-namespace.yaml
    ├── 10-redis.yaml       # Secret + Service + StatefulSet
    ├── 20-auth-app.yaml    # ConfigMap + Deployment + Service
    └── 30-billing-app.yaml
```

Endpoints do app:

| Método | Rota | Faz o quê |
|---|---|---|
| `PUT` | `/items/:id?ttl=60` | `redis.set()` com o corpo JSON |
| `GET` | `/items/:id` | `redis.get()` |
| `DELETE` | `/items/:id` | `redis.deleteKey()` |
| `GET` | `/keys` | `redis.keys()` (só as chaves deste app) |
| `GET` | `/report` | `redis.getOrSet()` com trava (`{ lock: true }`): 2s na primeira vez, instantâneo depois |
| `GET` | `/report?lock=0` | o mesmo, **sem** trava, para comparar |
| `DELETE` | `/report` | apaga o relatório do cache para repetir o teste |
| `GET` | `/healthz` | liveness (o processo está vivo?) |
| `GET` | `/readyz` | readiness (o Redis responde?) |

Toda resposta inclui `app` e `pod`, para você ver **qual réplica** respondeu. O `/report`
também diz se **esta** réplica executou a função cara (`computedHere`).

Configuração por variáveis de ambiente: `APP_PREFIX`, e para a conexão `REDIS_URL`
(`redis://:senha@host:6379`, ou `rediss://` com TLS), que tem prioridade, ou então
`REDIS_HOST`, `REDIS_PORT` e `REDIS_PASSWORD`.

---

## Etapa 1: Docker puro

**Conceitos:** uma *imagem* é um pacote imutável (código + Node + dependências).
Um *container* é uma imagem rodando. O `Dockerfile` é a receita da imagem.

Na raiz do repositório:

```bash
docker build -f examples/k8s-demo/Dockerfile -t redisover-demo:1.0 .
```

Leia o `Dockerfile`: ele tem **dois estágios**. O primeiro compila o TypeScript da
biblioteca e gera o pacote `.tgz` (igual ao que vai para o npm). O segundo só instala
esse pacote e copia o `server.js`. O TypeScript e as ferramentas de build **não vão**
para a imagem final, que fica menor e mais segura.

Rode um Redis e o app na mesma rede Docker:

```bash
docker network create demo
```

```bash
docker run -d --name redis --network demo redis:7-alpine redis-server --requirepass segredo
```

```bash
docker run -d --name auth-app --network demo -p 3001:3000 -e APP_PREFIX=auth-app -e REDIS_HOST=redis -e REDIS_PASSWORD=segredo redisover-demo:1.0
```

```bash
curl -X PUT localhost:3001/items/user:123 -d '{"role":"admin"}'
```

Repare: o app encontra o Redis pelo **nome** `redis`. Dentro de uma rede Docker,
o nome do container funciona como hostname.

Limpeza:

```bash
docker rm -f auth-app redis && docker network rm demo
```

## Etapa 2: Docker Compose

**Conceitos:** o Compose descreve vários containers num arquivo só. Veja no
`docker-compose.yml`: `volumes` (dados do Redis sobrevivem a reinícios),
`healthcheck` + `depends_on` (o app só sobe depois do Redis estar pronto).

```bash
docker compose -f examples/k8s-demo/docker-compose.yml up --build -d
```

Teste o isolamento por prefixo, a mesma chave em dois apps:

```bash
curl -X PUT localhost:3001/items/user:123 -d '{"role":"admin"}'
```

```bash
curl -X PUT localhost:3002/items/user:123 -d '{"plan":"pro"}'
```

```bash
curl localhost:3001/items/user:123
```

```bash
curl localhost:3002/items/user:123
```

Olhe dentro do Redis:

```bash
docker compose -f examples/k8s-demo/docker-compose.yml exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning keys "*"'
```

Você verá `auth-app:user:123` e `billing-app:user:123`. Teste o cache:
chame `curl localhost:3001/report` duas vezes e compare o `tookMs`.

Parar e apagar tudo (inclusive o volume):

```bash
docker compose -f examples/k8s-demo/docker-compose.yml down -v
```

## Etapa 3: Kubernetes

### Os conceitos, em uma frase cada

- **Pod**: a menor unidade; um ou mais containers rodando juntos.
- **Deployment**: "mantenha N pods iguais rodando". Se um morre, outro nasce. Atualiza sem downtime.
- **StatefulSet**: como o Deployment, mas para quem guarda dados (nome fixo `redis-0` e disco próprio).
- **Service**: um nome/IP estável na frente dos pods, com balanceamento de carga.
- **ConfigMap**: configuração (variáveis de ambiente) fora da imagem.
- **Secret**: igual ao ConfigMap, para senhas e tokens.
- **Probes**: *liveness* (se falhar, reinicia o container) e *readiness* (se falhar, tira o pod do tráfego).
- **Namespace**: uma "pasta" do cluster.

### Pré-requisitos

Instale [`kubectl`](https://kubernetes.io/docs/tasks/tools/) e um cluster local.
Recomendo o [`kind`](https://kind.sigs.k8s.io/) (Kubernetes dentro do Docker):

```bash
kind create cluster --name redisover
```

### Subir

1. Construa a imagem (se ainda não fez) e **carregue-a no cluster**. O cluster tem
   seu próprio registro de imagens e não enxerga as imagens do seu Docker local:

```bash
docker build -f examples/k8s-demo/Dockerfile -t redisover-demo:1.0 .
```

```bash
kind load docker-image redisover-demo:1.0 --name redisover
```

   (com minikube: `minikube image load redisover-demo:1.0`)

2. Aplique os manifestos:

```bash
kubectl apply -f examples/k8s-demo/k8s/
```

3. Acompanhe os pods subindo:

```bash
kubectl get pods -n redisover-demo -w
```

4. Acesse os apps pela sua máquina (cada comando num terminal):

```bash
kubectl port-forward -n redisover-demo svc/auth-app 3001:80
```

```bash
kubectl port-forward -n redisover-demo svc/billing-app 3002:80
```

Agora os mesmos `curl` da etapa 2 funcionam.

### Experimentos (é aqui que você aprende de verdade)

**1. Auto-recuperação.** Apague um pod e veja o Deployment criar outro:

```bash
kubectl delete pod -n redisover-demo -l app=auth-app --wait=false && kubectl get pods -n redisover-demo -w
```

**2. Escalar.** De 2 para 5 réplicas:

```bash
kubectl scale deployment auth-app -n redisover-demo --replicas=5
```

**3. Balanceamento.** Chame o Service por dentro do cluster e repare o campo `pod` mudando
(o `port-forward` sempre escolhe um pod só, por isso usamos um pod temporário):

```bash
kubectl run tmp -n redisover-demo --rm -it --image=curlimages/curl --restart=Never -- sh -c 'for i in 1 2 3 4 5 6; do curl -s auth-app/healthz; echo; done'
```

**4. Readiness na prática.** Derrube o Redis e veja os apps ficarem `0/1 READY`
(sem reiniciar, porque o liveness não depende do Redis):

```bash
kubectl scale statefulset redis -n redisover-demo --replicas=0
```

```bash
kubectl get pods -n redisover-demo
```

Volte com `--replicas=1`. Os dados continuam lá, graças ao volume persistente.

**5. Logs e desligamento gracioso.** Siga os logs e apague um pod; você verá
`SIGTERM received, shutting down...`:

```bash
kubectl logs -n redisover-demo -l app=billing-app -f
```

**6. Rolling update.** Mude algo no `server.js`, gere `redisover-demo:1.1`, carregue no
kind e atualize. O Kubernetes troca os pods um a um, sem derrubar o serviço:

```bash
kubectl set image deployment/auth-app app=redisover-demo:1.1 -n redisover-demo
```

```bash
kubectl rollout status deployment/auth-app -n redisover-demo
```

E se der errado: `kubectl rollout undo deployment/auth-app -n redisover-demo`.

**7. Cache stampede entre réplicas.** Com 2 ou mais réplicas e o cache vazio, várias
requisições simultâneas caem em pods diferentes. Sem trava, **cada uma** roda a função cara;
com `{ lock: true }` (padrão do `/report`), só uma roda e as outras esperam o valor:

```bash
kubectl scale deployment auth-app -n redisover-demo --replicas=3
```

```bash
kubectl run tmp -n redisover-demo --rm -it --image=curlimages/curl --restart=Never -- sh -c 'for i in 1 2 3 4 5 6; do curl -s auth-app/report & done; wait'
```

Conte quantas respostas têm `"computedHere":true`: deve ser **1**. Agora apague o cache
(`curl -X DELETE .../report`) e repita com `auth-app/report?lock=0`: serão **6**.

**8. Um terceiro app sem tocar no código.** Copie `30-billing-app.yaml` para
`40-orders-app.yaml`, troque `billing-app` por `orders-app` e aplique. Mais um projeto
dividindo o mesmo Redis, só com configuração.

### Limpar

```bash
kubectl delete namespace redisover-demo
```

```bash
kind delete cluster --name redisover
```

---

## Próximos passos para estudar

Em ordem de dificuldade:

1. **Ingress**: expor os apps por URL (`auth.localhost`, `billing.localhost`) em vez de `port-forward`.
2. **HorizontalPodAutoscaler**: escalar automaticamente pelo uso de CPU (precisa do `metrics-server`).
3. **Kustomize**: os arquivos `20-auth-app.yaml` e `30-billing-app.yaml` são quase iguais.
   Crie uma `base/` e um `overlay` por app (`kubectl apply -k`). Depois, conheça o **Helm**.
4. **CI/CD**: um GitHub Actions que constrói a imagem e publica no GitHub Container Registry (`ghcr.io`).
5. **Segurança**: tirar a senha do YAML (`kubectl create secret generic ...`, Sealed Secrets) e adicionar `NetworkPolicy`
   para que só os apps falem com o Redis.
6. **Redis em produção**: réplicas e alta disponibilidade (Redis Sentinel, chart da Bitnami) ou um serviço gerenciado.

> **Atenção:** a senha `troque-esta-senha` em `k8s/10-redis.yaml` e no Compose existe só para
> o exemplo funcionar sem configuração. Nunca faça commit de senhas reais.

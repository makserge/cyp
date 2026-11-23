LESS := npm exec -- lessc
ESBUILD := npm exec -- esbuild
TSC := npm exec -- tsc
APP := app
CSS := $(APP)/cyp.css
JS := $(APP)/cyp.js
ICONS := $(APP)/js/icons.ts
SYSD_USER := ~/.config/systemd/user
SERVICE := cyp.service
SERVER_JS := index.js fetcher.js eq.js eq-math.js spectrum.js spectrum-frame.js guard.js fs-safe.js loop-guard.js transfer.js
SERVER_TS := $(SERVER_JS:.js=.ts) api.ts

all: typecheck $(CSS) $(JS) $(SERVER_JS)

# type checks the page (app/) and the server; esbuild below only strips the types
typecheck:
	$(TSC) -p app
	$(TSC) -p .

icons: $(ICONS)

$(ICONS): $(APP)/icons/*
	$(APP)/svg2js.sh $(APP)/icons > $@

$(JS): $(APP)/js/* $(APP)/js/elements/* api.ts eq-math.ts spectrum-frame.ts
	$(ESBUILD) --bundle --target=es2017 $(APP)/js/cyp.ts --outfile=$@

# the server: index.ts (routes) loads the other compiled files (fetcher.js, eq.js, spectrum.js and their pure parts),
# each compiled from the .ts file of the same name
$(SERVER_JS): %.js: %.ts $(SERVER_TS)
	$(ESBUILD) $< --platform=node --format=cjs --target=node10 --outfile=$@

# the audio converter of the spectrum analyser (kept out of SERVER_JS above so that list is not touched)
spectrum-pcm.js: spectrum-pcm.ts
	$(ESBUILD) $< --platform=node --format=cjs --target=node10 --outfile=$@
all: spectrum-pcm.js

# unit tests (sync progress/ETA, equaliser, spectrum audio chunks and analysis), run with plain node
test:
	npm test

$(CSS): $(APP)/css/* $(APP)/css/elements/*
	$(LESS) -x $(APP)/css/cyp.less > $@

service: $(SERVICE)
	systemctl --user enable $(PWD)/$(SERVICE)

$(SERVICE): misc/cyp.service.template
	cat $^ | envsubst > $@

watch: all
	while inotifywait -e MODIFY -r --exclude '~$$' $(APP)/css $(APP)/js ; do make $^ ; done

clean:
	rm -f $(SERVICE) $(CSS) $(JS) $(SERVER_JS) spectrum-pcm.js

docker-image:
	docker build -t cyp .

docker-run:
	docker run --network=host cyp

.PHONY: all typecheck test watch icons service clean

.DELETE_ON_ERROR:

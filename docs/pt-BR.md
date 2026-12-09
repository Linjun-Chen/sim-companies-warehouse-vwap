# Sim Companies VWAP do estoque

[Escolher idioma](README.md)

Consulte o preço médio ponderado pelo volume (VWAP) e o preço unitário com desconto dos itens em estoque, por nível de qualidade. Por padrão, são exibidas as cotações de ontem e anteontem em UTC. Os gráficos diários oficiais por qualidade exigem o status Supporter no jogo.

## Instalação e atualização

1. Baixe `warehouse-vwap-v*.zip` em **Assets** e extraia os arquivos. [Versão mais recente](https://github.com/Linjun-Chen/sim-companies-warehouse-vwap/releases/latest)
2. Abra `chrome://extensions`, ative o **Modo do desenvolvedor** e clique em **Carregar sem compactação**. Selecione a pasta `warehouse-vwap` que contém `manifest.json`.
3. Entre no jogo e abra o estoque. Expanda **VWAP do estoque** para ver os preços dos itens em estoque ou abra um produto para consultar os preços por qualidade.

Para atualizar, substitua os arquivos na pasta carregada originalmente. Na extensão já instalada, clique no ícone de recarregar e depois atualize a aba do estoque. Ao manter a mesma pasta, você preserva as configurações e os preços em cache.

## Descontos e idioma

Na página do produto, clique na porcentagem ao lado do preço com desconto. É possível editar o desconto padrão do produto e os descontos de Q0 a Q12. Deixe um campo em branco para usar a configuração do nível superior ou digite 0 para aplicar o preço sem desconto. Os preços são recalculados ao salvar.

No menu da extensão, selecione as cotações históricas de ontem, de anteontem ou dos dois dias separadamente, com base no horário UTC. Você pode ativar a cotação de hoje no menu da extensão. Ela aparece separadamente como provisória quando o gráfico oficial tem dados para a data UTC de hoje. As cotações dos dois últimos dias completos em UTC são salvas no dispositivo por servidor, produto e qualidade. Os contratos recebidos exibem preços de referência para as ofertas pendentes. Com a consulta automática ativada, a extensão também busca preços de produtos e qualidades que você não tem em estoque.

A extensão segue o idioma do Chrome por padrão. Para trocar, abra a extensão na barra de ferramentas e acesse **Todas as configurações → Idioma**.
